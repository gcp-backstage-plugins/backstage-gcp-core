import { DirectoryAccount, DirectoryActivity, GcpCoreError, isValidEmail, normalizeEmail } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createGcpHttpClient, FetchLike, isGoogleApiHost } from '../auth/http';
import type { GcpAuth } from '../auth/types';
import type { HttpSeams } from '../itsm/real';
import { directoryFromLookup, DirectoryProvider } from './index';
import { jsonPath } from './real';

/** The only scope the directory needs (users.get, users.list): https://developers.google.com/workspace/admin/directory/reference/rest/v1/users/get */
export const DIRECTORY_USER_READONLY_SCOPE = 'https://www.googleapis.com/auth/admin.directory.user.readonly';

/** https://developers.google.com/workspace/admin/directory/reference/rest/v1/users */
const USERS_URL = 'https://admin.googleapis.com/admin/directory/v1/users';
/** `maxResults` of users.list is at most 500 (the method reference). */
const PAGE_SIZE = 500;
/** 100 000 deleted users; a longer listing is reported as an error, never read in part. */
const MAX_PAGES = 200;
const DELETED_CACHE_MS = 60_000;
/** `reason` values of a 403 that is a quota, not a permission (https://developers.google.com/workspace/admin/directory/v1/limits). */
const QUOTA_REASONS = new Set(['userRateLimitExceeded', 'rateLimitExceeded', 'quotaExceeded']);

/** Accepted values of `archivedAs`. */
export const ARCHIVED_AS = ['inactive', 'active', 'unknown'] as const;

/**
 * Where to read a `DirectoryAccount` in the `User` resource: dotted paths; on an array, `primary` picks the element
 * flagged `primary`, or the only one (`organizations.primary.costCenter`). Custom schema fields: `customSchemas.<schema>.<field>`.
 */
export interface GoogleWorkspaceFields {
  /** Default `name.fullName`. */
  displayName?: string;
  /** Default: the `value` of the `relations` entry of type `manager`. */
  managerEmail?: string;
  /** Account attribute name → path. */
  attributes?: Record<string, string>;
}

/** Options of the `google-workspace` directory. */
export interface GoogleWorkspaceDirectoryOptions extends HttpSeams {
  /** Customer id of the account (Admin console, Account settings), for the list of deleted users. */
  customerId: string;
  /**
   * Every domain and domain alias of the account. An address elsewhere is refused with an error: Google could not
   * say whether that person left.
   */
  domains: string[];
  /** Credentials carrying `DIRECTORY_USER_READONLY_SCOPE`. */
  auth: GcpAuth;
  /** What an archived, not suspended, user is (default `unknown`, which revokes nothing). */
  archivedAs?: DirectoryActivity;
  fields?: GoogleWorkspaceFields;
  now?: () => number;
}

interface User {
  id?: unknown;
  primaryEmail: string;
  aliases?: unknown;
  nonEditableAliases?: unknown;
  suspended?: unknown;
  archived?: unknown;
  relations?: unknown;
}

const invalid = (what: string) => new GcpCoreError('UPSTREAM_ERROR', `google-workspace directory: ${what}`);

const isUser = (v: unknown): v is User =>
  typeof v === 'object' && v !== null && typeof (v as { primaryEmail?: unknown }).primaryEmail === 'string';

const addressesOf = (u: User) =>
  [u.primaryEmail, ...(Array.isArray(u.aliases) ? u.aliases : []), ...(Array.isArray(u.nonEditableAliases) ? u.nonEditableAliases : [])]
    .filter((a): a is string => typeof a === 'string')
    .map(normalizeEmail);

function read(user: unknown, path: string): string | undefined {
  let cur: unknown = user;
  for (const segment of path.split('.')) {
    if (segment === 'primary' && Array.isArray(cur)) cur = cur.length === 1 ? cur[0] : cur.find(x => x?.primary === true);
    else cur = jsonPath(cur, segment);
  }
  return cur === undefined || cur === null || typeof cur === 'object' || cur === '' ? undefined : String(cur);
}

/** A 403 carrying a quota reason becomes a 429, so that the shared client retries it and reports an outage. */
const quotaAware =
  (inner: FetchLike): FetchLike =>
  async (url, init) => {
    const res = await inner(url, init);
    if (res.status !== 403) return res;
    let reasons: unknown[] = [];
    try {
      reasons = JSON.parse(await res.text()).error.errors.map((e: { reason?: unknown }) => e.reason);
    } catch {
      // Not a Google error body: a plain 403.
    }
    const status = reasons.some(r => QUOTA_REASONS.has(r as string)) ? 429 : 403;
    return { status, ok: false, text: async () => '' };
  };

/**
 * `google-workspace` directory: Admin SDK Directory API, read only. `users.get` (primary or alias address); on 404,
 * the list of deleted users (`users.list?showDeleted=true`, all pages, kept 60 s), where a match is `inactive`.
 * `suspended` is `inactive`. Every other doubt is an error or `unknown`, never "not found": a lookup failure, a
 * truncated list, two deleted accounts for one address, an address outside `domains`.
 */
export function createGoogleWorkspaceDirectoryProvider(options: GoogleWorkspaceDirectoryOptions): DirectoryProvider {
  const key = 'gcpCore.directory.googleWorkspace';
  if (!options.customerId) throw new GcpCoreError('CONFIG_INVALID', `${key}.customerId is required`);
  const domains = new Set(options.domains.map(d => d.trim().toLowerCase()));
  if (!domains.size || [...domains].some(d => !d || d.includes('@'))) {
    throw new GcpCoreError('CONFIG_INVALID', `${key}.domains must list the domains of the account (domain names, no address)`);
  }
  const archivedAs = options.archivedAs ?? 'unknown';
  if (!(ARCHIVED_AS as readonly string[]).includes(archivedAs)) {
    throw new GcpCoreError('CONFIG_INVALID', `${key}.archivedAs must be one of ${ARCHIVED_AS.join(', ')}`);
  }
  const fields = options.fields ?? {};
  const paths = [fields.displayName, fields.managerEmail, ...Object.values(fields.attributes ?? {})];
  const schemas = [...new Set(paths.flatMap(p => (p?.startsWith('customSchemas.') ? [p.split('.')[1]] : [])))];
  // The default projection (`basic`) carries no custom schema field (users.get, `projection`).
  const projection: Record<string, string> = schemas.length ? { projection: 'custom', customFieldMask: schemas.join(',') } : {};

  // The token step is not the lookup: whatever it fails with, it must not read as an answer about the address.
  const auth: GcpAuth = {
    mode: options.auth.mode,
    quotaProject: options.auth.quotaProject,
    getAccessToken: () => options.auth.getAccessToken(),
    async getRequestHeaders() {
      try {
        return await options.auth.getRequestHeaders();
      } catch (err) {
        const code = (err as GcpCoreError).code;
        if (code === 'CONFIG_INVALID' || code === 'UPSTREAM_UNAVAILABLE' || code === 'UPSTREAM_ERROR') throw err;
        const permanent = code === 'NOT_FOUND' || code === 'FORBIDDEN';
        throw new GcpCoreError(permanent ? 'CONFIG_INVALID' : 'UPSTREAM_UNAVAILABLE', 'google-workspace directory: no access token');
      }
    },
  };
  const http = createGcpHttpClient({
    auth,
    fetch: quotaAware(options.fetch ?? ((url, init) => fetch(url, init) as any)),
    sleep: options.sleep,
    telemetry: options.telemetry,
    allowedHosts: isGoogleApiHost,
    production: true,
    timeoutMs: 10_000,
  });
  const call = async (url: string, operation: string, query: Record<string, string | number | undefined>): Promise<unknown> => {
    try {
      return await http.request<unknown>({ url, query, target: 'directory', operation });
    } catch (err) {
      const { code } = err as GcpCoreError;
      // Only users.get can say that an address has no user.
      if (code === 'NOT_FOUND' && operation !== 'users.get') throw invalid(`${operation} answered not found`);
      if (code !== 'FORBIDDEN') throw err;
      throw new GcpCoreError(
        'CONFIG_INVALID',
        `google-workspace directory: ${operation} refused. Check that the service account has an admin role with the ` +
          `Users Read privilege on every organizational unit, that its token has the scope ${DIRECTORY_USER_READONLY_SCOPE}, ` +
          `that the Admin SDK API is enabled, and ${key}.customerId`,
        (err as GcpCoreError).details as Record<string, unknown>,
      );
    }
  };

  const listDeleted = async (): Promise<User[]> => {
    const users: User[] = [];
    const tokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = (await call(USERS_URL, 'users.list.deleted', {
        customer: options.customerId,
        showDeleted: 'true',
        maxResults: PAGE_SIZE,
        ...projection,
        pageToken,
      })) as { kind?: unknown; users?: unknown; nextPageToken?: unknown };
      // An empty page has no `users`; `kind` tells it from a body that is not a user list at all.
      const entries = body?.users ?? [];
      if (body?.kind !== 'admin#directory#users' || !Array.isArray(entries) || !entries.every(isUser)) {
        throw invalid('the list of deleted users is not a user list');
      }
      users.push(...entries);
      if (body.nextPageToken === undefined) return users;
      if (typeof body.nextPageToken !== 'string' || !body.nextPageToken || tokens.has(body.nextPageToken)) {
        throw invalid('the list of deleted users cannot be paged to its end');
      }
      tokens.add(body.nextPageToken);
      pageToken = body.nextPageToken;
    }
    throw invalid(`the list of deleted users has more than ${MAX_PAGES} pages`);
  };

  const now = options.now ?? Date.now;
  let cached: { users: Promise<User[]>; expires: number } | undefined;
  /** One listing shared by the lookups of a batch; a failure is not kept. */
  const deletedUsers = () => {
    if (!cached || cached.expires <= now()) {
      const entry = { users: listDeleted(), expires: now() + DELETED_CACHE_MS };
      entry.users.catch(() => {
        if (cached === entry) cached = undefined;
      });
      cached = entry;
    }
    return cached.users;
  };

  const toAccount = (email: string, user: User, activity: DirectoryActivity): DirectoryAccount => {
    const attributes: Record<string, string> = {};
    for (const [name, path] of Object.entries(fields.attributes ?? {})) {
      const value = read(user, path);
      if (value !== undefined) attributes[name] = value;
    }
    const account: DirectoryAccount = { email, activity, attributes };
    const displayName = read(user, fields.displayName ?? 'name.fullName');
    if (displayName) account.displayName = displayName;
    const relations = Array.isArray(user.relations) ? user.relations : [];
    const manager = fields.managerEmail ? read(user, fields.managerEmail) : read(relations.find(r => r?.type === 'manager'), 'value');
    if (manager && isValidEmail(normalizeEmail(manager))) account.managerEmail = normalizeEmail(manager);
    return account;
  };

  // A missing flag is unknown, never active nor inactive.
  const activityOf = (u: User): DirectoryActivity => {
    if (u.suspended === true) return 'inactive';
    if (u.archived === true) return archivedAs;
    return u.suspended === false ? 'active' : 'unknown';
  };

  return directoryFromLookup(
    'google-workspace',
    async email => {
      const parts = email.split('@');
      if (parts.length !== 2 || !parts[0] || !domains.has(parts[1])) {
        throw new GcpCoreError('INVALID_REQUEST', `google-workspace directory: the address is not in ${key}.domains`);
      }
      let user: unknown;
      try {
        user = await call(`${USERS_URL}/${encodeURIComponent(email)}`, 'users.get', projection);
      } catch (err) {
        if ((err as GcpCoreError).code !== 'NOT_FOUND') throw err;
        const matches = (await deletedUsers()).filter(u => addressesOf(u).includes(email));
        if (new Set(matches.map(u => u.id ?? u)).size > 1) {
          throw new GcpCoreError('CONFLICT', 'google-workspace directory: several deleted accounts have this address');
        }
        return matches[0] && toAccount(email, matches[0], 'inactive');
      }
      if (!isUser(user)) throw invalid('users.get did not return a user');
      return toAccount(email, user, activityOf(user));
    },
    4,
  );
}
