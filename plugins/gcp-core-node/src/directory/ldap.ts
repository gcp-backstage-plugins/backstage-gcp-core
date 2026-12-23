import { X509Certificate } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { DirectoryAccount, GcpCoreError, isValidEmail, normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { Client, Entry, Filter, FilterParser, ResultCodeError } from 'ldapts';
import type { TelemetryRecorder } from '../helpers/telemetry';
import { directoryFromLookup, DirectoryProvider } from './index';
import { activityReader } from './real';

/** Attribute names of the entry read into a `DirectoryAccount`. A multi-valued or binary value is left out. */
export interface LdapDirectoryFields {
  /** Default `displayName`. */
  displayName?: string;
  /** Attribute holding the manager's e-mail address (a DN, as `manager` usually holds, is ignored). */
  managerEmail?: string;
  /** Attribute of the active flag; absent = every entry of `baseDn` is active. */
  active?: string;
  activeValues?: string[];
  inactiveValues?: string[];
  /** Account attribute name → LDAP attribute (e.g. `roleCode: employeeType`). */
  attributes?: Record<string, string>;
}

/** Options of the `ldap` directory. */
export interface LdapDirectoryOptions {
  /** `ldaps://host[:port]`, or `ldap://host[:port]` with `startTls`. */
  url: string;
  startTls?: boolean;
  /** PEM certificates of a private CA; without it the system trust store is used. */
  ca?: string;
  /** A read-only account. */
  bindDn: string;
  bindPassword: string;
  baseDn: string;
  /** RFC 4515 filter with `{email}`; default `(mail={email})`. */
  filter?: string;
  /** Where departed accounts are moved: an entry found there is `inactive`, unless `baseDn` also has a live one. */
  departed?: { baseDn: string; filter?: string };
  fields?: LdapDirectoryFields;
  /** Deadline of one lookup, default 10 000 ms. */
  timeoutMs?: number;
  /** Default 5 000 ms. */
  connectTimeoutMs?: number;
  telemetry?: TelemetryRecorder;
}

const KEY = 'gcpCore.directory.ldap';
const DEFAULT_FILTER = '(mail={email})';
const configError = (what: string) => new GcpCoreError('CONFIG_INVALID', `${KEY}${what}`);

/**
 * The RDNs of a DN (RFC 4514), compared by value: lower case, blanks around separators dropped, and every escape
 * (`\,` or `\2c`) written one way, so that an escaped separator stays part of its value.
 */
function parseDn(dn: string): string[] {
  const rdns: string[] = [];
  let rdn = '';
  let blanks = '';
  let bytes: number[] = [];
  const literal = (text: string) => text.replace(/[\\,+= ]/g, c => `\\${c}`);
  const flush = () => {
    if (bytes.length) rdn += blanks + literal(Buffer.from(bytes).toString('utf8'));
    if (bytes.length) blanks = '';
    bytes = [];
  };
  for (let i = 0; i < dn.length; i++) {
    const hex = dn[i] === '\\' ? /^[0-9a-f]{2}/i.exec(dn.slice(i + 1, i + 3)) : null;
    if (hex) {
      bytes.push(parseInt(hex[0], 16));
      i += 2;
      continue;
    }
    flush();
    const c = dn[i];
    if (c === ' ') {
      // Kept only between two characters of a value.
      if (rdn && !/(^|[^\\])[=+]$/.test(rdn)) blanks += c;
    } else if (c === ',' || c === '+' || c === '=') {
      blanks = '';
      if (c === ',') {
        rdns.push(rdn);
        rdn = '';
      } else {
        rdn += c;
      }
    } else {
      rdn += blanks + (c === '\\' ? literal(dn[++i] ?? '') : c);
      blanks = '';
    }
  }
  flush();
  return [...rdns, rdn].map(r => r.toLowerCase());
}

/** True when `dn` is `base` or below it. */
function isUnder(dn: string[], base: string[]): boolean {
  const offset = dn.length - base.length;
  return offset >= 0 && base.every((rdn, i) => dn[offset + i] === rdn);
}

/** More than this from a server on one connection is cut off. */
const MAX_RECEIVED_BYTES = 5 * 1024 * 1024;

/** `{email}` replaced by the address, escaped as RFC 4515 §3 requires. */
const filterFor = (template: string, email: string) => template.replaceAll('{email}', () => Filter.escape(email));

const TLS_ERROR = /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/;

/** Only the class or the code of an error: an LDAP diagnostic message can carry a DN or a filter. */
function toCoreError(err: unknown, step: string): GcpCoreError {
  if (err instanceof GcpCoreError) return err;
  const code = (err as { code?: unknown }).code;
  const failed = (reason: string) => `ldap directory: ${step} failed (${reason})`;
  if (err instanceof ResultCodeError) {
    // RFC 4511 appendix A: 49 invalidCredentials, 50 insufficientAccessRights, 32 noSuchObject.
    if (code === 49 || code === 50 || code === 32) {
      return new GcpCoreError('CONFIG_INVALID', `${failed(err.name)}: check ${KEY}.bindDn, bindPassword, baseDn and the rights of the account`);
    }
    return new GcpCoreError('UPSTREAM_UNAVAILABLE', failed(err.name));
  }
  if (typeof code === 'string' && TLS_ERROR.test(code)) {
    return new GcpCoreError('CONFIG_INVALID', `${failed(code)}: the server certificate is not verified, check ${KEY}.url and ca`);
  }
  return new GcpCoreError('UPSTREAM_UNAVAILABLE', failed(typeof code === 'string' ? code : 'connection error or timeout'));
}

/**
 * `ldap` directory (RFC 4511): one connection per lookup, TLS with a verified certificate (LDAPS, or StartTLS,
 * RFC 4513 §3), simple bind, then an equality search of `baseDn` and, when it has no live entry, of
 * `departed.baseDn`. "Not found" only when every search succeeded, returned no entry and referred nowhere; several
 * entries, a referral, a size or time limit and any failure are errors. Referrals are never followed.
 */
export function createLdapDirectoryProvider(options: LdapDirectoryOptions): DirectoryProvider {
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    throw configError('.url must be an ldaps:// URL, or ldap:// with startTls');
  }
  const secure = url.protocol === 'ldaps:';
  if (!url.hostname || url.username || url.password || (!secure && url.protocol !== 'ldap:')) {
    throw configError('.url must be an ldaps:// URL, or ldap:// with startTls, without credentials');
  }
  if (secure && options.startTls) throw configError('.startTls goes with an ldap:// URL, not with ldaps://');
  if (!secure && !options.startTls) throw configError('.url is a plain connection: use ldaps://, or set startTls: true');
  for (const key of ['bindDn', 'bindPassword', 'baseDn'] as const) {
    // An empty password makes an unauthenticated bind (RFC 4513 §5.1.2), which may see nothing and report everybody gone.
    if (!options[key]) throw configError(`.${key} is required`);
  }
  if (options.ca !== undefined) {
    try {
      // Parsed only to fail at start on a value that is no certificate.
      void new X509Certificate(options.ca).subject;
    } catch {
      throw configError('.ca must be PEM certificates');
    }
  }
  const searches = { '': options.filter ?? DEFAULT_FILTER, '.departed': options.departed?.filter ?? options.filter ?? DEFAULT_FILTER };
  for (const [key, template] of Object.entries(searches)) {
    let valid = template.includes('{email}');
    try {
      FilterParser.parseString(filterFor(template, 'a@example.com'));
    } catch {
      valid = false;
    }
    if (!valid) throw configError(`${key}.filter must be an LDAP filter (RFC 4515) containing {email}`);
  }
  const departedBase = options.departed?.baseDn.trim() ? parseDn(options.departed.baseDn) : undefined;
  if (options.departed && (!departedBase || isUnder(parseDn(options.baseDn), departedBase))) {
    throw configError('.departed.baseDn must be set and must not be baseDn or contain it');
  }

  const fields = options.fields ?? {};
  // TRUE and FALSE are how LDAP writes a Boolean (RFC 4517 §3.3.3).
  const activityOf = activityReader({
    activeValues: fields.activeValues ?? ['TRUE', 'true', 'active', 'ACTIVE', '1'],
    inactiveValues: fields.inactiveValues ?? ['FALSE', 'false', 'inactive', 'INACTIVE', '0'],
  });
  const displayName = fields.displayName ?? 'displayName';
  const wanted = [displayName, fields.managerEmail, fields.active, ...Object.values(fields.attributes ?? {})].filter((a): a is string => !!a);
  // "1.1" asks for no attribute (RFC 4511 §4.5.1.8); an empty list would ask for all of them.
  const attributes = wanted.length ? [...new Set(wanted)] : ['1.1'];

  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || (secure ? 636 : 389));
  const tlsOptions: tls.ConnectionOptions = {
    // Explicit, so that NODE_TLS_REJECT_UNAUTHORIZED cannot switch verification off.
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    host,
    ...(net.isIP(host) ? {} : { servername: host }),
    ...(options.ca ? { ca: options.ca } : {}),
  };
  const timeoutMs = options.timeoutMs ?? 10_000;

  const connect = () => {
    let socket: net.Socket | undefined;
    const state = { connected: false };
    // Bounds what a server, or whoever answers for it, can make the backend buffer.
    const watch = <S extends net.Socket>(s: S): S => {
      let received = 0;
      s.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > MAX_RECEIVED_BYTES) s.destroy();
      });
      return s;
    };
    // One connection only: ldapts reconnects by itself, without the bind and, after StartTLS, without TLS.
    const once = <S extends net.Socket>(ready: 'connect' | 'secureConnect', open: () => S): S => {
      if (socket) throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'ldap directory: the server closed the connection');
      const opened = watch(open());
      opened.once(ready, () => {
        state.connected = true;
      });
      socket = opened;
      return opened;
    };
    const client = new Client({
      url: `${url.protocol}//${url.host}`,
      timeout: timeoutMs,
      connectTimeout: options.connectTimeoutMs ?? 5_000,
      ...(secure
        ? { tlsOptions, createSecureConnection: (() => once('secureConnect', () => tls.connect(port, host, tlsOptions))) as typeof tls.connect }
        : {
            createConnection: (() => once('connect', () => net.connect(port, host))) as typeof net.connect,
            // Only the StartTLS upgrade comes here: its socket is watched too.
            createSecureConnection: ((upgrade: tls.ConnectionOptions) => watch(tls.connect(upgrade))) as typeof tls.connect,
          }),
    });
    return { client, state, destroy: () => socket?.destroy() };
  };

  interface Found {
    main: Entry[];
    departed: Entry[];
    mainReferred: boolean;
    departedReferred: boolean;
  }

  const search = async (client: Client, baseDn: string, template: string, email: string) => {
    // No sizeLimit: ldapts returns a truncated answer to a client limit as a success; a server limit stays an error.
    const res = await client.search(baseDn, { scope: 'sub', filter: filterFor(template, email), attributes: [...attributes] });
    return { entries: res.searchEntries, referred: res.searchReferences.length > 0 };
  };

  const underDeparted = (e: Entry) => departedBase !== undefined && isUnder(parseDn(e.dn), departedBase);

  const exchange = async (client: Client, email: string, step: { name: string }): Promise<Found> => {
    if (options.startTls) {
      step.name = 'StartTLS';
      await client.startTLS({ ...tlsOptions });
    }
    step.name = 'bind';
    await client.bind(options.bindDn, options.bindPassword);
    step.name = 'search';
    const main = await search(client, options.baseDn, searches[''], email);
    const found: Found = { main: main.entries, departed: [], mainReferred: main.referred, departedReferred: false };
    if (options.departed && main.entries.every(underDeparted)) {
      const departed = await search(client, options.departed.baseDn, searches['.departed'], email);
      found.departed = departed.entries;
      found.departedReferred = departed.referred;
    }
    return found;
  };

  const run = async (email: string): Promise<Found> => {
    const { client, state, destroy } = connect();
    const step = { name: 'connection' };
    let timer: NodeJS.Timeout | undefined;
    try {
      // One deadline for the whole exchange: the StartTLS handshake has none of its own.
      return await Promise.race([
        exchange(client, email, step),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new GcpCoreError('UPSTREAM_UNAVAILABLE', `ldap directory: ${step.name} timed out`)), timeoutMs);
        }),
      ]);
    } catch (err) {
      throw toCoreError(err, state.connected ? step.name : 'connection');
    } finally {
      clearTimeout(timer);
      await client.unbind().catch(() => undefined);
      destroy();
    }
  };

  const read = (entry: Entry, attribute: string | undefined): string | undefined => {
    if (!attribute) return undefined;
    const name = Object.keys(entry).find(k => k !== 'dn' && k.toLowerCase() === attribute.toLowerCase());
    // One value, alone or in a list of one.
    const values = name === undefined ? [] : [entry[name]].flat();
    const single = values.length === 1 ? values[0] : undefined;
    return typeof single === 'string' && single !== '' ? single : undefined;
  };

  const toAccount = (email: string, entry: Entry, departed: boolean): DirectoryAccount => {
    const out: Record<string, string> = {};
    for (const [name, attribute] of Object.entries(fields.attributes ?? {})) {
      const value = read(entry, attribute);
      if (value !== undefined) out[name] = value;
    }
    let activity: DirectoryAccount['activity'] = fields.active ? activityOf(read(entry, fields.active)) : 'active';
    if (departed) activity = 'inactive';
    const account: DirectoryAccount = { email, activity, attributes: out };
    const name = read(entry, displayName);
    if (name) account.displayName = name;
    const manager = read(entry, fields.managerEmail);
    if (manager && isValidEmail(normalizeEmail(manager))) account.managerEmail = normalizeEmail(manager);
    return account;
  };

  const only = (entries: Entry[]) => {
    if (entries.length > 1) throw new GcpCoreError('CONFLICT', 'ldap directory: several entries have this address');
    return entries[0];
  };
  const referred = () =>
    new GcpCoreError('UPSTREAM_ERROR', 'ldap directory: the server refers part of the search elsewhere (referrals are not followed)');

  const lookup = async (email: string): Promise<DirectoryAccount | undefined> => {
    if (!email) throw new GcpCoreError('INVALID_REQUEST', 'ldap directory: an e-mail address is required');
    const { main, departed, mainReferred, departedReferred } = await run(email);
    const live = only(main.filter(e => !underDeparted(e)));
    if (live) {
      const account = toAccount(email, live, false);
      // A live entry may sit behind the referral: an inactive one here does not settle it.
      if (mainReferred && account.activity === 'inactive') throw referred();
      return account;
    }
    if (mainReferred) throw referred();
    const gone = new Map([...main.filter(underDeparted), ...departed].map(e => [JSON.stringify(parseDn(e.dn)), e]));
    const entry = only([...gone.values()]);
    if (entry) return toAccount(email, entry, true);
    if (departedReferred) throw referred();
    return undefined;
  };

  const tracked = (email: string) =>
    options.telemetry
      ? options.telemetry.track({ target: 'directory', operation: 'ldap.lookup', origin: 'JOB' }, () => lookup(email))
      : lookup(email);

  return directoryFromLookup('ldap', tracked, 4);
}
