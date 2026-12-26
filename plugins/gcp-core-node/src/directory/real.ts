import type { LoggerService } from '@backstage/backend-plugin-api';
import { DirectoryAccount, DirectoryActivity, GcpCoreError, isValidEmail, normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createRefusedEmailLog } from '../helpers/refusedEmails';
import { createHeaderAuth } from '../auth/headerAuth';
import { createGcpHttpClient, FetchLike } from '../auth/http';
import type { HttpSeams } from '../itsm/real';
import type { TelemetryRecorder } from '../helpers/telemetry';
import { directoryFromLookup, DirectoryProvider } from './index';

/** Reads `a.b.0.c` from a JSON value; undefined when any step is missing. */
export function jsonPath(value: unknown, path: string): unknown {
  let cur: unknown = value;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    // read only, nothing is assigned; the path is the operator's field mapping
    // nosemgrep: javascript.lang.security.audit.prototype-pollution.prototype-pollution-loop.prototype-pollution-loop
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

/** How a directory record maps to a `DirectoryAccount`. */
export interface HttpDirectoryFields {
  /** Path of the active flag; absent = every known account is active. */
  active?: string;
  /** Values meaning active when the field is not a boolean (default `true`, `active`, `ACTIVE`, `1`). */
  activeValues?: string[];
  /**
   * Values meaning inactive (default `false`, `inactive`, `INACTIVE`, `0`). A value in neither list is `unknown`, never
   * inactive: only a value the adopter named can make a person purgeable.
   */
  inactiveValues?: string[];
  displayName?: string;
  managerEmail?: string;
  /** Account attribute name → path (e.g. `roleCode: job.code`). */
  attributes?: Record<string, string>;
}

/** Reads an active flag against the configured values (defaults: see `HttpDirectoryFields`). */
export function activityReader(fields: { activeValues?: string[]; inactiveValues?: string[] }): (value: unknown) => DirectoryActivity {
  const activeValues = new Set((fields.activeValues ?? ['true', 'active', 'ACTIVE', '1']).map(String));
  const inactiveValues = new Set((fields.inactiveValues ?? ['false', 'inactive', 'INACTIVE', '0']).map(String));
  // A missing or structured value is unknown, never inactive: a path typo must not mark everybody as a leaver.
  return v => {
    if (v === undefined || v === null || typeof v === 'object') return 'unknown';
    if (typeof v === 'boolean') return v ? 'active' : 'inactive';
    if (activeValues.has(String(v))) return 'active';
    if (inactiveValues.has(String(v))) return 'inactive';
    return 'unknown';
  };
}

/** OAuth 2.0 client credentials (RFC 6749 §4.4, https://www.rfc-editor.org/rfc/rfc6749#section-4.4). */
export interface ClientCredentials {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
}

/**
 * Access token by client credentials, cached until 60 s before `expires_in` (default lifetime 300 s when the server
 * gives none); concurrent callers share one request; a failure is not cached. Client authentication with HTTP Basic,
 * id and secret form-encoded first (RFC 6749 §2.3.1, https://www.rfc-editor.org/rfc/rfc6749#section-2.3.1).
 */
export function createClientCredentialsTokenSource(
  options: ClientCredentials & { fetch?: FetchLike; now?: () => number; timeoutMs?: number; telemetry?: TelemetryRecorder },
) {
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init) as any);
  const now = options.now ?? Date.now;
  let cached: { token: string; expires: number } | undefined;
  let inflight: Promise<string> | undefined;
  const basic = Buffer.from(`${encodeURIComponent(options.clientId)}:${encodeURIComponent(options.clientSecret)}`).toString('base64');
  const load = async () => {
    const form = new URLSearchParams({ grant_type: 'client_credentials' });
    if (options.scope) form.set('scope', options.scope);
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await doFetch(options.tokenUrl, {
        method: 'POST',
        headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString(),
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
        redirect: 'manual',
      });
    } catch {
      throw new GcpCoreError('UPSTREAM_UNAVAILABLE', 'directory token endpoint unreachable');
    }
    if (!res.ok) throw new GcpCoreError(res.status === 400 || res.status === 401 ? 'FORBIDDEN' : 'UPSTREAM_ERROR', `directory token endpoint: HTTP ${res.status}`, { status: res.status });
    let body: { access_token?: unknown; expires_in?: unknown };
    try {
      body = JSON.parse(await res.text());
    } catch {
      throw new GcpCoreError('UPSTREAM_ERROR', 'directory token endpoint: response is not JSON');
    }
    if (typeof body.access_token !== 'string' || !body.access_token) throw new GcpCoreError('UPSTREAM_ERROR', 'directory token endpoint: no access_token');
    const lifetime = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 300;
    cached = { token: body.access_token, expires: now() + Math.max(0, lifetime - 60) * 1000 };
    return body.access_token;
  };
  return {
    async getToken(): Promise<string> {
      if (cached && cached.expires > now()) return cached.token;
      const tracked = () =>
        options.telemetry ? options.telemetry.track({ target: 'directory', operation: 'oauth2.token', origin: 'JOB' }, load) : load();
      inflight ??= tracked().finally(() => {
        inflight = undefined;
      });
      return inflight;
    },
    /** Drops the cached token, only if it is still `token` (a late 401 for an old token keeps a fresh one). */
    invalidate(token?: string) {
      if (token === undefined || cached?.token === token) cached = undefined;
    },
  };
}

/** Options of the `http` directory. */
export interface HttpDirectoryOptions extends HttpSeams {
  /** Lookup URL with `{email}` (URL-encoded), e.g. `https://hr.example.com/api/people/{email}`. */
  url: string;
  authType: 'bearer' | 'header' | 'oauth2-client-credentials';
  /** For `header`: the header carrying the token (e.g. `X-Api-Key`). */
  headerName?: string;
  token?: string;
  clientCredentials?: ClientCredentials;
  fields?: HttpDirectoryFields;
  /**
   * Optional second call when the record gives a manager id, not an e-mail: `url` with `{id}`, the id read at
   * `idField` of the first record, the e-mail at `emailField` of the second.
   */
  managerLookup?: { idField: string; url: string; emailField: string };
  /** Where a manager e-mail outside the suite's format is reported (once per address); optional. */
  logger?: Pick<LoggerService, 'warn'>;
}

/**
 * `http` directory: one GET per person (plus the optional manager lookup), JSON mapped by `fields`. 404 means
 * unknown; other failures raise (never "inactive" by mistake); a missing `active` value, or one in neither
 * `activeValues` nor `inactiveValues`, is `unknown`. A 401 with OAuth2 refreshes the token once. No record
 * is logged (SUITE.md §5); a manager e-mail outside the suite's format is dropped and logged once (the address only).
 */
export function createHttpDirectoryProvider(options: HttpDirectoryOptions): DirectoryProvider {
  const refused = createRefusedEmailLog('directory', options.logger);
  if (!/\{email\}/.test(options.url)) throw new GcpCoreError('CONFIG_INVALID', 'gcpCore.directory.http.url must contain {email}');
  if (!['bearer', 'header', 'oauth2-client-credentials'].includes(options.authType)) {
    throw new GcpCoreError('CONFIG_INVALID', 'gcpCore.directory.http.authType must be one of bearer, header, oauth2-client-credentials');
  }
  // An HTTP field name is a token (RFC 9110 §5.1): no CR, LF, space or colon can reach the request.
  if (options.headerName !== undefined && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(options.headerName)) {
    throw new GcpCoreError('CONFIG_INVALID', 'gcpCore.directory.http.headerName must be an HTTP header name');
  }
  const oauth = options.authType === 'oauth2-client-credentials';
  if (oauth && !options.clientCredentials) {
    throw new GcpCoreError('CONFIG_INVALID', 'gcpCore.directory.http: tokenUrl, clientId and clientSecret are required for oauth2-client-credentials');
  }
  const tokens =
    oauth && options.clientCredentials
      ? createClientCredentialsTokenSource({ ...options.clientCredentials, fetch: options.fetch, telemetry: options.telemetry })
      : undefined;
  const headers = async (): Promise<Record<string, string>> => {
    if (tokens) return { authorization: `Bearer ${await tokens.getToken()}`, accept: 'application/json' };
    if (options.authType === 'header') return { [(options.headerName ?? 'x-api-key').toLowerCase()]: options.token ?? '', accept: 'application/json' };
    return { authorization: `Bearer ${options.token ?? ''}`, accept: 'application/json' };
  };
  const http = createGcpHttpClient({ auth: createHeaderAuth(headers), fetch: options.fetch, sleep: options.sleep, telemetry: options.telemetry });
  const get = async (url: string, operation: string): Promise<unknown | undefined> => {
    for (let attempt = 0; ; attempt++) {
      const used = tokens ? await tokens.getToken() : undefined;
      try {
        return await http.request<unknown>({ url, target: 'directory', operation });
      } catch (err) {
        const e = err as GcpCoreError;
        if (e.code === 'NOT_FOUND') return undefined;
        if (tokens && attempt === 0 && (e.details as { status?: number })?.status === 401) {
          tokens.invalidate(used);
          continue;
        }
        throw err;
      }
    }
  };
  const f = options.fields ?? {};
  const activityOf = activityReader(f);
  const str = (v: unknown) => (v === undefined || v === null || typeof v === 'object' ? undefined : String(v));

  return directoryFromLookup('http', async email => {
    const record = await get(options.url.replace('{email}', () => encodeURIComponent(email)), 'people.get');
    if (record === undefined) return undefined;
    let managerEmail = f.managerEmail ? str(jsonPath(record, f.managerEmail)) : undefined;
    if (options.managerLookup) {
      const id = str(jsonPath(record, options.managerLookup.idField));
      if (id) {
        const manager = await get(options.managerLookup.url.replace('{id}', () => encodeURIComponent(id)), 'people.manager');
        managerEmail = manager === undefined ? undefined : str(jsonPath(manager, options.managerLookup.emailField));
      }
    }
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw new GcpCoreError('UPSTREAM_ERROR', 'directory: the response is not a record');
    }
    const rawActive = f.active ? jsonPath(record, f.active) : true;
    const attributes: Record<string, string> = {};
    for (const [name, path] of Object.entries(f.attributes ?? {})) {
      const v = str(jsonPath(record, path));
      if (v !== undefined) attributes[name] = v;
    }
    const account: DirectoryAccount = {
      email,
      activity: activityOf(rawActive),
      attributes,
    };
    const displayName = f.displayName ? str(jsonPath(record, f.displayName)) : undefined;
    if (displayName) account.displayName = displayName;
    if (managerEmail && isValidEmail(normalizeEmail(managerEmail))) account.managerEmail = normalizeEmail(managerEmail);
    else refused(managerEmail);
    return account;
  });
}

/** A catalog User entity as the `catalog` directory reads it. */
export interface CatalogUser {
  metadata: { name: string; namespace?: string; title?: string; labels?: Record<string, string> };
  spec?: { profile?: { email?: string; displayName?: string } };
}

/**
 * `catalog` directory: User entities by `spec.profile.email`
 * (https://backstage.io/docs/features/software-catalog/descriptor-format#kind-user). A user present in the catalog is
 * active (the catalog has no lifecycle flag); `metadata.labels` become attributes; no manager. An e-mail claimed by
 * several entities is not resolved. Trust: whoever can register a User entity controls what it claims (HOW_TO_INTEGRATE.md).
 * A User entity whose e-mail is outside the suite's format is ignored, and the address logged once through
 * `options.logger`.
 */
export function createCatalogDirectoryProvider(
  source: { findUsersByEmail(emails: string[]): Promise<CatalogUser[]> },
  options: { logger?: Pick<LoggerService, 'warn'> } = {},
): DirectoryProvider {
  const refused = createRefusedEmailLog('directory', options.logger);
  const toAccount = (u: CatalogUser): DirectoryAccount | undefined => {
    const raw = u.spec?.profile?.email;
    if (typeof raw !== 'string') return undefined;
    if (!isValidEmail(normalizeEmail(raw))) {
      refused(raw);
      return undefined;
    }
    return {
      email: normalizeEmail(raw),
      displayName: u.spec?.profile?.displayName ?? u.metadata.title ?? u.metadata.name,
      activity: 'active',
      attributes: { ...(u.metadata.labels ?? {}) },
    };
  };
  const lookup = async (emails: string[]) => {
    const wanted = new Set(emails.map(normalizeEmail));
    const out = new Map<string, DirectoryAccount>();
    if (!wanted.size) return out;
    // An e-mail claimed by several User entities is ambiguous: whoever can register a User could claim anyone's
    // e-mail, so none of them is taken (the person is unknown).
    const ambiguous = new Set<string>();
    for (const u of await source.findUsersByEmail([...wanted])) {
      const a = toAccount(u);
      if (!a || !wanted.has(a.email)) continue;
      if (out.has(a.email)) ambiguous.add(a.email);
      else out.set(a.email, a);
    }
    for (const e of ambiguous) out.delete(e);
    return new Map([...out.entries()].sort(([a], [b]) => a.localeCompare(b)));
  };
  return {
    id: 'catalog',
    async getAccount(email) {
      return (await lookup([email])).get(normalizeEmail(email));
    },
    async getActivity(email) {
      try {
        return (await lookup([email])).get(normalizeEmail(email))?.activity ?? 'unknown';
      } catch {
        return 'unknown';
      }
    },
    getAccounts: lookup,
  };
}
