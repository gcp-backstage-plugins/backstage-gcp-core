/**
 * In-process LDAP server for tests, over real sockets and real TLS: simple bind, search (equality, presence, and, or,
 * not), StartTLS, unbind (RFC 4511, https://www.rfc-editor.org/rfc/rfc4511). BER with definite lengths only.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

export interface TestCertificate {
  key: string;
  cert: string;
}

/** A throwaway self-signed certificate for `san` (made with openssl; no key is committed). */
export function testCertificate(san = 'IP:127.0.0.1'): TestCertificate {
  const dir = mkdtempSync(path.join(tmpdir(), 'ldap-cert-'));
  try {
    const key = path.join(dir, 'key.pem');
    const cert = path.join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=ldap-test', '-addext', `subjectAltName=${san}`, '-keyout', key, '-out', cert],
      { stdio: 'ignore' },
    );
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

interface Node {
  tag: number;
  value: Buffer;
  end: number;
}

function read(buf: Buffer, at = 0): Node | undefined {
  if (buf.length < at + 2) return undefined;
  let length = buf[at + 1];
  let start = at + 2;
  if (length & 0x80) {
    const n = length & 0x7f;
    if (buf.length < start + n) return undefined;
    length = buf.readUIntBE(start, n);
    start += n;
  }
  if (buf.length < start + length) return undefined;
  return { tag: buf[at], value: buf.subarray(start, start + length), end: start + length };
}

function children(node: Node): Node[] {
  const out: Node[] = [];
  for (let at = 0; at < node.value.length; ) {
    const child = read(node.value, at)!;
    out.push(child);
    at = child.end;
  }
  return out;
}

function tlv(tag: number, ...parts: Array<Buffer | string>): Buffer {
  const value = Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p) : p)));
  if (value.length < 0x80) return Buffer.concat([Buffer.from([tag, value.length]), value]);
  const head = Buffer.from([tag, 0x84, 0, 0, 0, 0]);
  head.writeUInt32BE(value.length, 2);
  return Buffer.concat([head, value]);
}

const result = (tag: number, code: number) => tlv(tag, tlv(0x0a, Buffer.from([code])), tlv(0x04), tlv(0x04, 'secret diagnostic (mail=someone)'));

export interface LdapEntry {
  dn: string;
  [attribute: string]: string | string[];
}

/** A parsed search filter, as the server received it. */
export type LdapFilter =
  | { op: '&' | '|'; filters: LdapFilter[] }
  | { op: '!'; filter: LdapFilter }
  | { op: '='; attribute: string; value: string }
  | { op: 'present'; attribute: string }
  | { op: 'other' };

function parseFilter(node: Node): LdapFilter {
  if (node.tag === 0xa0 || node.tag === 0xa1) return { op: node.tag === 0xa0 ? '&' : '|', filters: children(node).map(parseFilter) };
  if (node.tag === 0xa2) return { op: '!', filter: parseFilter(children(node)[0]) };
  if (node.tag === 0xa3) {
    const [attribute, value] = children(node);
    return { op: '=', attribute: attribute.value.toString(), value: value.value.toString() };
  }
  if (node.tag === 0x87) return { op: 'present', attribute: node.value.toString() };
  return { op: 'other' };
}

const valuesOf = (entry: LdapEntry, attribute: string): string[] => {
  const name = Object.keys(entry).find(k => k.toLowerCase() === attribute.toLowerCase());
  return name ? [entry[name]].flat() : [];
};

function matches(entry: LdapEntry, filter: LdapFilter): boolean {
  if (filter.op === '&') return filter.filters.every(f => matches(entry, f));
  if (filter.op === '|') return filter.filters.some(f => matches(entry, f));
  if (filter.op === '!') return !matches(entry, filter.filter);
  if (filter.op === '=') return valuesOf(entry, filter.attribute).some(v => v.toLowerCase() === filter.value.toLowerCase());
  return filter.op === 'present' && (filter.attribute.toLowerCase() === 'objectclass' || valuesOf(entry, filter.attribute).length > 0);
}

export interface FakeLdapOptions {
  certificate: TestCertificate;
  /** `ldaps` (default) or `starttls` (plain listener upgraded by the extended operation). */
  mode?: 'ldaps' | 'starttls';
  entries?: LdapEntry[];
  /** Misbehaviours. */
  bindCode?: number;
  startTlsCode?: number;
  /** Result code of the searches of a base (default 0); the entries are sent first. */
  searchCode?: (base: string) => number;
  /** A continuation reference sent with the searches of a base. */
  referral?: (base: string) => boolean;
  /** Close the connection after this step, instead of waiting for the next request. */
  closeAfter?: 'bind' | 'startTls';
  /**
   * Extra clear bytes in the same write as the StartTLS answer: the beginning of a successful bind response to
   * message 3, sized so that the bind refusal the server sends later would complete it.
   */
  unfinishedBindAfterStartTls?: boolean;
  /** Bytes of one attribute value sent for each search, before its result. */
  floodSearch?: number;
  /** Never answer this step. */
  silentOn?: 'bind' | 'search' | 'tlsHandshake';
}

export interface FakeLdap {
  url: string;
  port: number;
  searches: Array<{ base: string; filter: LdapFilter; attributes: string[] }>;
  /** Every bind received, and whether it came over TLS. */
  binds: Array<{ dn: string; password: string; encrypted: boolean }>;
  connections: () => number;
  maxOpen: () => number;
  close(): Promise<void>;
}

/** Starts the server on a free local port. */
export async function fakeLdap(options: FakeLdapOptions): Promise<FakeLdap> {
  const mode = options.mode ?? 'ldaps';
  const searches: FakeLdap['searches'] = [];
  const binds: FakeLdap['binds'] = [];
  const sockets = new Set<net.Socket>();
  let connections = 0;
  let open = 0;
  let maxOpen = 0;

  const serve = (socket: net.Socket, encrypted: boolean) => {
    let buffer = Buffer.alloc(0);
    const handle = (message: Node) => {
      const [id, op] = children(message);
      const send = (body: Buffer) => socket.write(tlv(0x30, tlv(0x02, id.value), body));
      const parts = op.tag === 0x42 ? [] : children(op);
      if (op.tag === 0x60) {
        binds.push({ dn: parts[1].value.toString(), password: parts[2].value.toString(), encrypted });
        if (options.silentOn === 'bind') return;
        send(result(0x61, options.bindCode ?? 0));
        if (options.closeAfter === 'bind') socket.end();
      } else if (op.tag === 0x63) {
        const base = parts[0].value.toString();
        const filter = parseFilter(parts[6]);
        const attributes = children(parts[7]).map(a => a.value.toString());
        searches.push({ base, filter, attributes });
        if (options.silentOn === 'search') return;
        if (options.floodSearch) {
          send(tlv(0x64, tlv(0x04, `cn=big,${base}`), tlv(0x30, tlv(0x30, tlv(0x04, 'mail'), tlv(0x31, tlv(0x04, Buffer.alloc(options.floodSearch, 'a')))))));
        }
        for (const entry of options.entries ?? []) {
          if (!entry.dn.toLowerCase().endsWith(base.toLowerCase()) || !matches(entry, filter)) continue;
          const attrs = attributes.flatMap(a => (valuesOf(entry, a).length ? [tlv(0x30, tlv(0x04, a), tlv(0x31, ...valuesOf(entry, a).map(v => tlv(0x04, v))))] : []));
          send(tlv(0x64, tlv(0x04, entry.dn), tlv(0x30, ...attrs)));
        }
        if (options.referral?.(base)) send(tlv(0x73, tlv(0x04, 'ldaps://elsewhere.example.com/dc=example,dc=com')));
        send(result(0x65, options.searchCode?.(base) ?? 0));
      } else if (op.tag === 0x77) {
        const code = mode === 'starttls' ? (options.startTlsCode ?? 0) : 2;
        if (options.unfinishedBindAfterStartTls) {
          const refusal = tlv(0x30, tlv(0x02, Buffer.from([3])), result(0x61, options.bindCode ?? 0));
          const fields = Buffer.concat([tlv(0x0a, Buffer.from([0])), tlv(0x04), Buffer.from([0x04, refusal.length])]);
          const bind = Buffer.concat([Buffer.from([0x61, fields.length + refusal.length]), fields]);
          const id3 = tlv(0x02, Buffer.from([3]));
          const unfinished = Buffer.concat([Buffer.from([0x30, id3.length + bind.length + refusal.length]), id3, bind]);
          socket.write(Buffer.concat([tlv(0x30, tlv(0x02, id.value), result(0x78, code)), unfinished]));
        } else {
          send(result(0x78, code));
        }
        if (code !== 0) return;
        if (options.closeAfter === 'startTls') {
          // Complete the handshake, then drop the connection before the bind arrives.
          socket.removeAllListeners('data');
          const upgraded = new tls.TLSSocket(socket, { isServer: true, ...options.certificate });
          upgraded.on('error', () => undefined);
          upgraded.once('secure', () => upgraded.end());
          return;
        }
        socket.removeAllListeners('data');
        if (options.silentOn === 'tlsHandshake') return;
        const upgraded = new tls.TLSSocket(socket, { isServer: true, ...options.certificate });
        upgraded.on('error', () => socket.destroy());
        serve(upgraded, true);
      }
    };
    const onData = (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      for (let message = read(buffer); message; message = read(buffer)) {
        buffer = buffer.subarray(message.end);
        handle(message);
      }
    };
    socket.on('data', onData);
    socket.on('error', () => undefined);
  };

  const accept = (socket: net.Socket) => {
    connections++;
    maxOpen = Math.max(maxOpen, ++open);
    sockets.add(socket);
    socket.once('close', () => {
      open--;
      sockets.delete(socket);
    });
    serve(socket, mode === 'ldaps');
  };
  const server = mode === 'ldaps' ? tls.createServer(options.certificate, accept) : net.createServer(accept);
  server.on('tlsClientError', () => undefined);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `${mode === 'ldaps' ? 'ldaps' : 'ldap'}://127.0.0.1:${port}`,
    port,
    searches,
    binds,
    connections: () => connections,
    maxOpen: () => maxOpen,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
