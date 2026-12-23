import type { FetchLike } from '../auth/http';

/** A request as the fake Admin SDK Directory API saw it. */
export interface WorkspaceRequest {
  url: URL;
  headers: Record<string, string>;
}

export interface FakeUser {
  id?: string;
  primaryEmail?: string;
  aliases?: string[];
  [key: string]: unknown;
}

/**
 * Fake of the two Admin SDK Directory API reads gcp-core makes: `users.get` (by primary or alias address, 404 when
 * no live user carries it) and `users.list?showDeleted=true` (paged by `pageSize`). `fail` overrides any answer.
 * https://developers.google.com/workspace/admin/directory/reference/rest/v1/users
 */
export function fakeWorkspace(
  options: {
    users?: FakeUser[];
    deleted?: FakeUser[];
    pageSize?: number;
    fail?: (req: WorkspaceRequest) => { status: number; body?: unknown } | undefined;
  } = {},
) {
  const seen: WorkspaceRequest[] = [];
  const fetch: FetchLike = async (u, init) => {
    const req = { url: new URL(u), headers: init.headers };
    seen.push(req);
    const reply = (status: number, body?: unknown) => ({
      status,
      ok: status < 300,
      text: async () => (body === undefined ? '' : JSON.stringify(body)),
    });
    const failure = options.fail?.(req);
    if (failure) return reply(failure.status, failure.body);
    const path = req.url.pathname;
    if (path === '/admin/directory/v1/users') {
      const size = options.pageSize ?? 500;
      const from = Number(req.url.searchParams.get('pageToken') ?? 0);
      const all = options.deleted ?? [];
      const page = all.slice(from, from + size);
      return reply(200, {
        kind: 'admin#directory#users',
        ...(page.length ? { users: page } : {}),
        ...(from + size < all.length ? { nextPageToken: String(from + size) } : {}),
      });
    }
    const key = decodeURIComponent(path.slice('/admin/directory/v1/users/'.length));
    const user = (options.users ?? []).find(x => [x.primaryEmail, ...(x.aliases ?? [])].some(a => a?.toLowerCase() === key));
    return user ? reply(200, user) : reply(404, { error: { code: 404, message: 'Resource Not Found: userKey' } });
  };
  return { fetch, seen };
}

/** An error body as Google APIs send it, with its `reason`. */
export const googleError = (status: number, reason: string) => ({ status, body: { error: { code: status, errors: [{ reason }] } } });
