import { mockServices } from '@backstage/backend-test-utils';
import { ConfigReader } from '@backstage/config';
import type { FetchLike } from '../auth/http';
import { readGcpCoreSettings } from '../service/config';
import { shadowGitOpsProvider } from '../service/shadowProviders';
import { replaceFileMutation } from './mutations';
import { createGithubGitOpsProvider, createGitlabGitOpsProvider } from './real';
import { createSimulatedGitOpsProvider } from './simulated';
import type { GcpGitOpsProvider, GitOpsChangeRequestInput } from './types';

type Answer = { status?: number; json?: unknown; throws?: Error } | undefined;
function host(route: (method: string, url: URL, body: any) => Answer) {
  const seen: Array<{ method: string; url: URL; body: any }> = [];
  const fetch: FetchLike = async (u, init) => {
    const url = new URL(u);
    const body = init.body ? JSON.parse(init.body) : undefined;
    seen.push({ method: init.method, url, body });
    const r = route(init.method, url, body);
    if (r?.throws) throw r.throws;
    const status = r?.status ?? (r ? 200 : 404);
    const text = r?.json === undefined ? '' : JSON.stringify(r.json);
    return { status, ok: status < 300, text: async () => text };
  };
  return { fetch, seen };
}
const input: GitOpsChangeRequestInput = {
  repository: 'grp/iac',
  branch: 'gcp-core/change-1',
  title: 'Allow bigquery',
  description: 'Adds bigquery',
  actorEmail: 'dev@example.com',
  mutations: [replaceFileMutation('env/new.txt', 'n')],
  autoMerge: true,
  environment: 'dev',
  expectedVersions: { 'env/new.txt': null },
};
const sleep = async () => undefined;

describe('GitLab auto-merge', () => {
  const P = '/api/v4/projects/grp%2Fiac';
  const ready = { state: 'opened', merge_when_pipeline_succeeds: false, head_pipeline: { status: 'running' }, detailed_merge_status: 'ci_still_running' };
  const lost = { throws: Object.assign(new Error('timeout'), { name: 'TimeoutError' }) };
  function gitlab(o: { version?: string; mr?: unknown[]; merge?: Answer; cancel?: Answer; shadowMode?: unknown } = {}) {
    const states = [...(o.mr ?? [ready])];
    const h = host((method, url) => {
      if (method === 'GET' && url.pathname === P) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.pathname === `${P}/repository/branches/main`) return { json: { commit: { id: 'head1' } } };
      if (method === 'GET' && url.pathname === '/api/v4/version') return { json: { version: o.version ?? '17.11.0-ee' } };
      if (method === 'POST' && url.pathname === `${P}/repository/commits`) return { status: 201, json: { id: 'abc123' } };
      if (method === 'POST' && url.pathname === `${P}/merge_requests`) return { status: 201, json: { iid: 9, web_url: 'https://gitlab.example.com/m/9' } };
      if (method === 'GET' && url.pathname === `${P}/merge_requests/9`) return { json: states.length > 1 ? states.shift() : states[0] };
      if (method === 'PUT' && url.pathname === `${P}/merge_requests/9/merge`) return o.merge ?? { json: { state: 'opened', merge_when_pipeline_succeeds: true } };
      if (method === 'POST' && url.pathname === `${P}/merge_requests/9/cancel_merge_when_pipeline_succeeds`) return o.cancel ?? { status: 201, json: { status: 'success' } };
      return undefined;
    });
    const shadowMode = ('shadowMode' in o ? o.shadowMode : false) as boolean;
    const provider = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode, fetch: h.fetch, sleep });
    return { ...h, provider, merges: () => h.seen.filter(s => s.method === 'PUT') };
  }

  it('asks for auto-merge with the SHA of the commit it created', async () => {
    const g = gitlab();
    const r = await g.provider.openChangeRequest(input);
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'enabled' });
    expect(g.merges().map(m => m.body)).toEqual([{ auto_merge: true, sha: 'abc123' }]);
  });

  it('waits until GitLab has a pipeline and has checked the merge request', async () => {
    const g = gitlab({ mr: [{ head_pipeline: null, detailed_merge_status: 'preparing' }, { head_pipeline: {}, detailed_merge_status: 'checking' }, ready] });
    expect((await g.provider.openChangeRequest(input)).autoMerge).toBe('enabled');
    expect(g.seen.filter(s => s.url.pathname.endsWith('/merge_requests/9') && s.method === 'GET')).toHaveLength(3);
  });

  it.each([
    ['no pipeline: the merge would not wait for any check', { mr: [{ head_pipeline: null, detailed_merge_status: 'mergeable' }] }],
    ['the merge request is still being checked', { mr: [{ head_pipeline: {}, detailed_merge_status: 'unchecked' }] }],
    ['a GitLab older than 17.11, which does not know auto_merge', { version: '17.10.4-ee' }],
    ['an unreadable version', { version: 'unknown' }],
  ])('does not call the merge endpoint: %s', async (_name, o) => {
    const g = gitlab(o);
    const r = await g.provider.openChangeRequest(input);
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'unsupported_or_blocked' });
    expect(r.warnings?.join()).toMatch(/auto-merge not enabled/);
    expect(g.merges()).toEqual([]);
  });

  it.each([
    ['400', { status: 400 }],
    ['401', { status: 401 }],
    ['405', { status: 405 }],
    ['409', { status: 409 }],
    ['422', { status: 422 }],
  ])('a refusal (%s) leaves the merge request open, says so, and is asked once', async (_name, merge) => {
    const g = gitlab({ merge });
    const r = await g.provider.openChangeRequest(input);
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'unsupported_or_blocked', changeRequest: { id: '9' } });
    expect(g.merges()).toHaveLength(1);
    expect(g.seen.some(s => s.method === 'DELETE')).toBe(false);
  });

  it.each([
    ['timeout', lost],
    ['503', { status: 503 }],
    ['408', { status: 408 }],
  ])('a lost answer (%s): cancels, reads again, and says not enabled only when it reads "not set"', async (_name, merge) => {
    const g = gitlab({ merge });
    const r = await g.provider.openChangeRequest(input);
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'unsupported_or_blocked' });
    expect(g.seen.slice(-3).map(s => `${s.method} ${s.url.pathname.split('/').pop()}`)).toEqual(['PUT merge', 'POST cancel_merge_when_pipeline_succeeds', 'GET 9']);
  });

  it.each([
    ['merged meanwhile', { state: 'merged', merge_when_pipeline_succeeds: false }, 'enabled'],
    ['still set', { state: 'opened', merge_when_pipeline_succeeds: true }, 'unknown'],
    ['being merged', { state: 'locked', merge_when_pipeline_succeeds: false }, 'unknown'],
    ['an answer that does not say', { state: 'opened' }, 'unknown'],
  ])('a lost answer, read back %s', async (_name, after, outcome) => {
    const g = gitlab({ mr: [ready, after], merge: lost });
    const r = await g.provider.openChangeRequest(input);
    expect(r.autoMerge).toBe(outcome);
    expect(r.warnings?.join()).toMatch(/auto-merge/);
  });

  it.each([
    ['429', { status: 429 }],
    ['503', { status: 503 }],
  ])('%s is asked once, then cancelled and read again', async (_name, merge) => {
    const g = gitlab({ merge });
    await g.provider.openChangeRequest(input);
    expect(g.merges()).toHaveLength(1);
    expect(g.seen.filter(s => s.url.pathname.endsWith('cancel_merge_when_pipeline_succeeds'))).toHaveLength(1);
  });

  it.each([
    ['refused', { status: 403 }],
    ['not answered', lost],
    ['answered with an error', { status: 201, json: { status: 'error', http_status: 406 } }],
  ])('a time-out whose cancellation is %s: unknown, without saying cancelled', async (_name, cancel) => {
    const g = gitlab({ merge: lost, cancel });
    const r = await g.provider.openChangeRequest(input);
    expect(r.autoMerge).toBe('unknown');
    expect(r.warnings?.join()).toMatch(/cancellation was not confirmed/);
    expect(r.warnings?.join()).not.toMatch(/cancelled/);
  });

  it('auto-merge already set by somebody else is left alone and said to be set', async () => {
    const g = gitlab({ mr: [{ ...ready, merge_when_pipeline_succeeds: true }] });
    const r = await g.provider.openChangeRequest(input);
    expect(r.autoMerge).toBe('already_set');
    expect(r.warnings?.join()).toMatch(/already set/);
    expect(g.seen.filter(s => s.method === 'PUT' || s.url.pathname.endsWith('cancel_merge_when_pipeline_succeeds'))).toEqual([]);
  });

  it.each([
    ['a merge in progress', { state: 'locked' }, 'unknown'],
    ['a merge in progress with auto-merge set', { state: 'locked', merge_when_pipeline_succeeds: true }, 'unknown'],
    ['already merged', { state: 'merged' }, 'already_merged'],
    ['closed', { state: 'closed' }, 'unsupported_or_blocked'],
  ])('reads the state before asking: %s', async (_name, first, outcome) => {
    const g = gitlab({ mr: [{ ...ready, ...first }] });
    const r = await g.provider.openChangeRequest(input);
    expect(r.autoMerge).toBe(outcome);
    expect(r.warnings?.length).toBeGreaterThan(0);
    expect(g.merges()).toEqual([]);
  });

  it('a 200 answer of a closed merge request is not enabled', async () => {
    const g = gitlab({ merge: { json: { state: 'closed', merge_when_pipeline_succeeds: true } } });
    expect((await g.provider.openChangeRequest(input)).autoMerge).toBe('unsupported_or_blocked');
  });

  it('a 200 whose body is null is read again', async () => {
    const g = gitlab({ mr: [ready, { state: 'merged' }], merge: { json: null } });
    expect((await g.provider.openChangeRequest(input)).autoMerge).toBe('enabled');
  });

  it('a lost answer and an unreadable merge request: unknown', async () => {
    let reads = 0;
    const g = gitlab({ merge: lost, cancel: lost });
    const get = g.seen;
    const provider = createGitlabGitOpsProvider({
      baseUrl: 'https://gitlab.example.com',
      token: 't',
      shadowMode: false,
      sleep,
      fetch: host((method, url) => {
        get.push({ method, url, body: undefined });
        if (url.pathname === P) return { json: { default_branch: 'main' } };
        if (url.pathname === `${P}/repository/branches/main`) return { json: { commit: { id: 'head1' } } };
        if (url.pathname === '/api/v4/version') return { json: { version: '17.11.0' } };
        if (url.pathname === `${P}/repository/commits`) return { json: { id: 'abc123' } };
        if (url.pathname === `${P}/merge_requests`) return { json: { iid: 9 } };
        if (method === 'GET' && url.pathname === `${P}/merge_requests/9`) return reads++ ? lost : { json: ready };
        return method === 'PUT' || url.pathname.endsWith('cancel_merge_when_pipeline_succeeds') ? lost : undefined;
      }).fetch,
    });
    expect((await provider.openChangeRequest(input)).autoMerge).toBe('unknown');
  });

  it.each([
    ['opened and not set', { state: 'opened', merge_when_pipeline_succeeds: false }, 'unsupported_or_blocked'],
    ['merged at once', { state: 'merged', merge_when_pipeline_succeeds: false }, 'enabled'],
    ['being merged', { state: 'locked', merge_when_pipeline_succeeds: true }, 'unknown'],
  ])('reads the answer of the merge call: %s', async (_name, json, outcome) => {
    const g = gitlab({ merge: { json } });
    expect((await g.provider.openChangeRequest(input)).autoMerge).toBe(outcome);
  });

  it.each(['true', 1, {}])('asks only for the boolean true, not %p', async autoMerge => {
    const g = gitlab();
    const r = await g.provider.openChangeRequest({ ...input, autoMerge: autoMerge as unknown as boolean });
    expect(r.autoMerge).toBeUndefined();
    expect(g.merges()).toEqual([]);
  });

  it.each([undefined, null, 0, ''])('writes only when shadowMode is false, not %p', async shadowMode => {
    const g = gitlab({ shadowMode });
    expect((await g.provider.openChangeRequest(input)).status).toBe('shadow_skip');
    expect(g.seen.filter(s => s.method !== 'GET')).toEqual([]);
  });

  it('asks nothing when the input does not ask', async () => {
    const g = gitlab();
    const r = await g.provider.openChangeRequest({ ...input, autoMerge: undefined });
    expect(r.autoMerge).toBeUndefined();
    expect(g.merges()).toEqual([]);
    expect(g.seen.some(s => s.url.pathname.endsWith('/version'))).toBe(false);
  });
});

describe('GitHub auto-merge', () => {
  const protective = [{ type: 'pull_request', parameters: { dismiss_stale_reviews_on_push: true, required_approving_review_count: 1 } }];
  function github(o: { apiBaseUrl?: string; rules?: Answer; graphql?: Answer; after?: Answer; before?: Answer; disable?: Answer; shadowMode?: unknown } = {}) {
    let reads = 0;
    const h = host((method, url, body) => {
      const path = url.pathname.replace(/^\/api\/v3/, '');
      const unset = { json: { state: 'open', merged: false, auto_merge: null } };
      if (method === 'GET' && path === '/repos/grp/iac/pulls/4') return (reads++ === 0 ? o.before : o.after) ?? unset;
      if (url.pathname.endsWith('/graphql')) {
        if (body.query.includes('disablePull')) return o.disable ?? { json: { data: { disablePullRequestAutoMerge: { pullRequest: { number: 4 } } } } };
        return o.graphql ?? { json: { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: '2026-01-01T00:00:00Z' } } } } } };
      }
      if (path === '/repos/grp/iac') return { json: { default_branch: 'main' } };
      if (path === '/repos/grp/iac/rules/branches/main') return o.rules ?? { json: protective };
      if (method === 'GET' && path === '/repos/grp/iac/git/ref/heads/main') return { json: { object: { sha: 'base' } } };
      if (method === 'GET' && path === '/repos/grp/iac/git/commits/base') return { json: { tree: { sha: 't0' } } };
      if (method === 'GET' && path === '/repos/grp/iac/git/trees/t0') return { json: { tree: [] } };
      if (method === 'POST' && path === '/repos/grp/iac/git/trees') return { json: { sha: 't1' } };
      if (method === 'POST' && path === '/repos/grp/iac/git/commits') return { json: { sha: 'head123' } };
      if (method === 'POST' && path === '/repos/grp/iac/git/refs') return { json: {} };
      if (method === 'POST' && path === '/repos/grp/iac/pulls') return { json: { number: 4, node_id: 'PR_node', html_url: 'https://git.example.com/grp/iac/pull/4' } };
      return undefined;
    });
    const provider = createGithubGitOpsProvider({ apiBaseUrl: o.apiBaseUrl, token: 't', shadowMode: ('shadowMode' in o ? o.shadowMode : false) as boolean, fetch: h.fetch, sleep });
    return { ...h, provider, mutations: () => h.seen.filter(s => s.url.pathname.endsWith('/graphql')) };
  }

  it('enables auto-merge at the head it created when the base branch dismisses approvals on push', async () => {
    const g = github();
    expect(await g.provider.openChangeRequest(input)).toMatchObject({ status: 'opened', autoMerge: 'enabled' });
    const [m] = g.mutations();
    expect(m.url.toString()).toBe('https://api.github.com/graphql');
    expect(m.body.query).toContain('enablePullRequestAutoMerge');
    expect(m.body.variables).toEqual({ input: { pullRequestId: 'PR_node', expectedHeadOid: 'head123' } });
  });

  it('uses /api/graphql on GitHub Enterprise Server', async () => {
    const g = github({ apiBaseUrl: 'https://ghe.example.com/api/v3/' });
    await g.provider.openChangeRequest(input);
    expect(g.mutations()[0].url.toString()).toBe('https://ghe.example.com/api/graphql');
  });

  it.each([
    ['no rule', { json: [] }],
    ['approvals kept on push', { json: [{ type: 'pull_request', parameters: { dismiss_stale_reviews_on_push: false, required_approving_review_count: 2 } }] }],
    ['no required approval', { json: [{ type: 'pull_request', parameters: { dismiss_stale_reviews_on_push: true, required_approving_review_count: 0 } }] }],
    ['rules not readable', { status: 403 }],
    ['rules endpoint absent', { status: 404 }],
  ])('does not enable it without the protection: %s', async (_name, rules) => {
    const g = github({ rules });
    const r = await g.provider.openChangeRequest(input);
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'unsupported_or_blocked' });
    expect(r.warnings?.join()).toMatch(/auto-merge not enabled/);
    expect(g.mutations()).toEqual([]);
  });

  it.each([
    ['a GraphQL error', { json: { errors: [{ message: 'Pull request is in clean status' }] } }],
    ['no auto-merge request in the answer', { json: { data: { enablePullRequestAutoMerge: null } } }],
    ['HTTP 401', { status: 401 }],
    ['HTTP 502', { status: 502 }],
    ['no answer', { throws: Object.assign(new Error('timeout'), { name: 'TimeoutError' }) }],
  ])('%s leaves the pull request open and says so', async (_name, graphql) => {
    const g = github({ graphql });
    const r = await g.provider.openChangeRequest(input);
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'unsupported_or_blocked', changeRequest: { id: '4' } });
    expect(r.warnings?.join()).not.toContain('clean status');
    expect(g.mutations().filter(m => m.body.query.includes('enablePull'))).toHaveLength(1);
    expect(g.seen.some(s => s.method === 'DELETE')).toBe(false);
  });

  it.each([
    ['no answer', { throws: Object.assign(new Error('timeout'), { name: 'TimeoutError' }) }],
    ['HTTP 502', { status: 502 }],
    ['an answer without the request', { json: { data: { enablePullRequestAutoMerge: null } } }],
  ])('not confirmed (%s): disables, then reads the pull request', async (_name, graphql) => {
    const g = github({ graphql });
    await g.provider.openChangeRequest(input);
    expect(g.mutations().map(m => /(enable|disable)PullRequestAutoMerge/.exec(m.body.query)?.[1])).toEqual(['enable', 'disable']);
    expect(g.mutations()[1].body.variables).toEqual({ input: { pullRequestId: 'PR_node' } });
    expect(g.seen.at(-1)?.url.pathname).toBe('/repos/grp/iac/pulls/4');
  });

  it.each([
    ['merged', { json: { state: 'closed', merged: true, auto_merge: null } }, 'enabled'],
    ['still set', { json: { state: 'open', merged: false, auto_merge: { merge_method: 'merge' } } }, 'unknown'],
    ['unreadable', { status: 403 }, 'unknown'],
  ])('not confirmed, read back %s', async (_name, after, outcome) => {
    const g = github({ graphql: { status: 502 }, after });
    expect((await g.provider.openChangeRequest(input)).autoMerge).toBe(outcome);
  });

  it('a definite refusal (HTTP 401) is not followed by a disable', async () => {
    const g = github({ graphql: { status: 401 } });
    await g.provider.openChangeRequest(input);
    expect(g.mutations()).toHaveLength(1);
  });

  it('a GraphQL answer with errors is not enabled, whatever its data says', async () => {
    const json = { errors: [{ message: 'x' }], data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: {} } } } };
    const g = github({ graphql: { json } });
    expect((await g.provider.openChangeRequest(input)).autoMerge).toBe('unsupported_or_blocked');
    expect(g.mutations()).toHaveLength(2);
  });

  it.each([
    ['not answered', { throws: Object.assign(new Error('timeout'), { name: 'TimeoutError' }) }],
    ['answered with errors', { json: { errors: [{ message: 'x' }] } }],
    ['refused', { status: 403 }],
  ])('a lost answer whose cancellation is %s: unknown, without saying cancelled', async (_name, disable) => {
    const g = github({ graphql: { status: 502 }, disable });
    const r = await g.provider.openChangeRequest(input);
    expect(r.autoMerge).toBe('unknown');
    expect(r.warnings?.join()).toMatch(/cancellation was not confirmed/);
    expect(r.warnings?.join()).not.toMatch(/cancelled/);
  });

  it('auto-merge already set by somebody else is left alone and said to be set', async () => {
    const g = github({ before: { json: { state: 'open', merged: false, auto_merge: { merge_method: 'merge' } } } });
    const r = await g.provider.openChangeRequest(input);
    expect(r.autoMerge).toBe('already_set');
    expect(r.warnings?.join()).toMatch(/already set/);
    expect(g.mutations()).toEqual([]);
  });

  it.each([
    ['already merged', { state: 'closed', merged: true, auto_merge: null }, 'already_merged'],
    ['closed', { state: 'closed', merged: false, auto_merge: null }, 'unsupported_or_blocked'],
  ])('reads the state before asking: %s', async (_name, json, outcome) => {
    const g = github({ before: { json } });
    expect((await g.provider.openChangeRequest(input)).autoMerge).toBe(outcome);
    expect(g.mutations()).toEqual([]);
  });

  it('refused, then read as merged: merged, not by this request', async () => {
    const g = github({ graphql: { json: { errors: [{ message: 'x' }] } }, after: { json: { state: 'closed', merged: true, auto_merge: null } } });
    expect((await g.provider.openChangeRequest(input)).autoMerge).toBe('already_merged');
  });

  it('a 200 whose body is null is read again', async () => {
    const g = github({ graphql: { json: null }, after: { json: { state: 'closed', merged: true, auto_merge: null } } });
    expect((await g.provider.openChangeRequest(input)).autoMerge).toBe('enabled');
  });

  it.each(['true', 1, {}])('asks only for the boolean true, not %p', async autoMerge => {
    const g = github();
    const r = await g.provider.openChangeRequest({ ...input, autoMerge: autoMerge as unknown as boolean });
    expect(r.autoMerge).toBeUndefined();
    expect(g.mutations()).toEqual([]);
  });

  it.each([undefined, null, 0, ''])('writes only when shadowMode is false, not %p', async shadowMode => {
    const g = github({ shadowMode });
    expect((await g.provider.openChangeRequest(input)).status).toBe('shadow_skip');
    expect(g.seen.filter(s => s.method !== 'GET')).toEqual([]);
  });
});

describe('the operator switch and the shadow boundary', () => {
  const logger = mockServices.logger.mock();
  function wrapped(o: { shadowMode?: boolean; environments?: string[]; provider?: GcpGitOpsProvider; failAudit?: boolean } = {}) {
    const rows: any[] = [];
    const audit = {
      append: jest.fn(async (row: any) => {
        if (o.failAudit && row.action.endsWith('auto_merge')) throw new Error('db down');
        rows.push(row);
      }),
    } as any;
    const simulated = createSimulatedGitOpsProvider();
    const provider = shadowGitOpsProvider(o.provider ?? simulated, {
      shadowMode: o.shadowMode ?? false,
      logger,
      audit,
      autoMergeEnvironments: o.environments,
    });
    return { provider, simulated, rows };
  }

  it.each([
    ['the switch is absent', undefined, 'dev'],
    ['the list is empty', [], 'dev'],
    ['another environment', ['dev'], 'prod'],
    ['no environment in the request', ['dev'], undefined],
  ])('asks nothing when %s: not_allowed', async (_name, environments, environment) => {
    const w = wrapped({ environments });
    const r = await w.provider.openChangeRequest({ ...input, environment });
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'not_allowed' });
    expect(w.simulated.requests[0].autoMerge).toBe(false);
  });

  it.each(['true', 1, {}])('passes the resolved switch to the provider for %p', async autoMerge => {
    const w = wrapped({ environments: [] });
    const r = await w.provider.openChangeRequest({ ...input, autoMerge: autoMerge as unknown as boolean, environment: 'prod' });
    expect(r.autoMerge).toBeUndefined();
    expect(w.simulated.requests[0].autoMerge).toBe(false);
  });

  it.each(['true', 1, {}])('the simulator asks only for the boolean true, not %p', async autoMerge => {
    const r = await createSimulatedGitOpsProvider().openChangeRequest({ ...input, autoMerge: autoMerge as unknown as boolean });
    expect(r.autoMerge).toBeUndefined();
  });

  it('a list given as a string allows nothing', async () => {
    const w = wrapped({ environments: 'dev-prod' as unknown as string[] });
    expect((await w.provider.openChangeRequest(input)).autoMerge).toBe('not_allowed');
  });

  it.each([undefined, null, 0, ''])('is live only when shadowMode is false, not %p', async shadowMode => {
    const simulated = createSimulatedGitOpsProvider();
    const provider = shadowGitOpsProvider(simulated, { shadowMode: shadowMode as unknown as boolean, logger });
    await expect(provider.openChangeRequest(input)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(simulated.requests).toEqual([]);
  });

  it('audits an unknown outcome as unknown', async () => {
    const simulated = createSimulatedGitOpsProvider();
    const unsure: GcpGitOpsProvider = {
      ...simulated,
      openChangeRequest: async i => ({ ...(await simulated.openChangeRequest(i)), autoMerge: 'unknown' }),
    };
    const w = wrapped({ environments: ['dev'], provider: unsure });
    expect((await w.provider.openChangeRequest(input)).autoMerge).toBe('unknown');
    expect(w.rows[1].details.outcome).toBe('unknown');
  });

  it.each([undefined, false, true])('gives the provider its own copy of the input (autoMerge %p)', async autoMerge => {
    const w = wrapped({ environments: ['dev'] });
    const mine = { ...input, autoMerge };
    if (autoMerge === undefined) delete mine.autoMerge;
    await w.provider.openChangeRequest(mine);
    expect(w.simulated.requests[0]).not.toBe(mine);
    expect('autoMerge' in w.simulated.requests[0]).toBe(autoMerge !== undefined);
  });

  it('keeps the request as it was made when the caller changes its object meanwhile', async () => {
    const simulated = createSimulatedGitOpsProvider();
    const mine: GitOpsChangeRequestInput = { ...input };
    delete mine.autoMerge;
    const late: GcpGitOpsProvider = {
      ...simulated,
      openChangeRequest: async i => {
        mine.autoMerge = true;
        mine.branch = 'other';
        return simulated.openChangeRequest(i);
      },
    };
    const w = wrapped({ environments: [], provider: late });
    const r = await w.provider.openChangeRequest(mine);
    expect(r.autoMerge).toBeUndefined();
    expect(w.rows.map(row => row.details.branch)).toEqual([input.branch]);
  });

  it.each([
    ['asked and not allowed', true, 'enabled'],
    ['not asked', undefined, 'enabled'],
    ['not asked, unsure', undefined, 'unknown'],
  ] as const)('reports and audits what the provider answers: %s', async (_name, autoMerge, answer) => {
    const simulated = createSimulatedGitOpsProvider();
    const own: GcpGitOpsProvider = { ...simulated, openChangeRequest: async i => ({ ...(await simulated.openChangeRequest(i)), autoMerge: answer }) };
    const w = wrapped({ environments: [], provider: own });
    const r = await w.provider.openChangeRequest({ ...input, autoMerge });
    expect(r.autoMerge).toBe(answer);
    expect(r.warnings?.join()).toMatch(/not allowed/);
    expect(w.rows[1].details.outcome).toBe(answer === 'enabled' ? 'executed' : answer);
  });

  it.each(['already_set', 'already_merged'] as const)('audits %s as such, never as executed', async outcome => {
    const simulated = createSimulatedGitOpsProvider();
    const own: GcpGitOpsProvider = { ...simulated, openChangeRequest: async i => ({ ...(await simulated.openChangeRequest(i)), autoMerge: outcome }) };
    const w = wrapped({ environments: ['dev'], provider: own });
    expect((await w.provider.openChangeRequest(input)).autoMerge).toBe(outcome);
    expect(w.rows[1].details.outcome).toBe(outcome);
  });

  it('the audit row of auto-merge set by somebody else does not say executed (GitLab provider)', async () => {
    const P = '/api/v4/projects/grp%2Fiac';
    const h = host((method, url) => {
      if (url.pathname === P) return { json: { default_branch: 'main' } };
        if (url.pathname === `${P}/repository/branches/main`) return { json: { commit: { id: 'head1' } } };
      if (url.pathname === '/api/v4/version') return { json: { version: '17.11.0' } };
      if (url.pathname === `${P}/repository/commits`) return { json: { id: 'abc123' } };
      if (url.pathname === `${P}/merge_requests`) return { json: { iid: 9 } };
      if (method === 'GET' && url.pathname === `${P}/merge_requests/9`) return { json: { state: 'opened', merge_when_pipeline_succeeds: true } };
      return undefined;
    });
    const real = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, fetch: h.fetch, sleep });
    const w = wrapped({ environments: ['dev'], provider: real });
    await w.provider.openChangeRequest(input);
    expect(w.rows[1].details.outcome).toBe('already_set');
  });

  it('forwards an allowed request and writes a separate audit row', async () => {
    const w = wrapped({ environments: ['dev'] });
    expect((await w.provider.openChangeRequest(input)).autoMerge).toBe('enabled');
    expect(w.rows.map(r => [r.action, r.dryRun, r.details.outcome])).toEqual([
      ['gcpcore.gitops.change_request.open', false, 'executed'],
      ['gcpcore.gitops.change_request.auto_merge', false, 'executed'],
    ]);
    expect(w.rows[1].details).toMatchObject({ environment: 'dev', branch: input.branch });
  });

  it('a provider that ignores the field (an older override) is reported as unsupported', async () => {
    const simulated = createSimulatedGitOpsProvider();
    const older: GcpGitOpsProvider = {
      ...simulated,
      openChangeRequest: async i => {
        const { autoMerge: _dropped, ...r } = await simulated.openChangeRequest(i);
        return r;
      },
    };
    const w = wrapped({ environments: ['dev'], provider: older });
    expect((await w.provider.openChangeRequest(input)).autoMerge).toBe('unsupported_or_blocked');
    expect(w.rows[1].details.outcome).toBe('unsupported_or_blocked');
  });

  it('a lost auto-merge audit row is a warning, never a failure', async () => {
    const w = wrapped({ environments: ['dev'], failAudit: true });
    const r = await w.provider.openChangeRequest(input);
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'enabled' });
    expect(r.warnings).toContain('audit row not stored');
  });

  it('shadow mode writes nothing and records the request in the shadow_skip details', async () => {
    const w = wrapped({ shadowMode: true, environments: ['dev'] });
    const r = await w.provider.openChangeRequest(input);
    expect(r.status).toBe('shadow_skip');
    expect(w.simulated.requests).toEqual([]);
    expect(w.rows).toHaveLength(1);
    expect(w.rows[0]).toMatchObject({ dryRun: true, details: { outcome: 'shadow_skip', autoMerge: 'requested', environment: 'dev' } });
  });

  it('reads the switch from gcpCore.gitops.autoMerge.environments, off by default', () => {
    expect(readGcpCoreSettings(new ConfigReader({})).gitopsAutoMergeEnvironments).toEqual([]);
    const on = new ConfigReader({ gcpCore: { gitops: { autoMerge: { environments: ['dev'] } } } });
    expect(readGcpCoreSettings(on).gitopsAutoMergeEnvironments).toEqual(['dev']);
  });
});
