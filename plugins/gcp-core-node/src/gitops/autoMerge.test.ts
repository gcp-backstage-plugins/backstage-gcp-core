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
};
const sleep = async () => undefined;

describe('GitLab auto-merge', () => {
  const P = '/api/v4/projects/grp%2Fiac';
  const ready = { head_pipeline: { status: 'running' }, detailed_merge_status: 'ci_still_running' };
  function gitlab(o: { version?: string; mr?: unknown[]; merge?: Answer } = {}) {
    const states = [...(o.mr ?? [ready])];
    const h = host((method, url) => {
      if (method === 'GET' && url.pathname === P) return { json: { default_branch: 'main' } };
      if (method === 'GET' && url.pathname === '/api/v4/version') return { json: { version: o.version ?? '17.11.0-ee' } };
      if (method === 'POST' && url.pathname === `${P}/repository/commits`) return { status: 201, json: { id: 'abc123' } };
      if (method === 'POST' && url.pathname === `${P}/merge_requests`) return { status: 201, json: { iid: 9, web_url: 'https://gitlab.example.com/m/9' } };
      if (method === 'GET' && url.pathname === `${P}/merge_requests/9`) return { json: states.length > 1 ? states.shift() : states[0] };
      if (method === 'PUT' && url.pathname === `${P}/merge_requests/9/merge`) return o.merge ?? { json: { state: 'opened', merge_when_pipeline_succeeds: true } };
      return undefined;
    });
    const provider = createGitlabGitOpsProvider({ baseUrl: 'https://gitlab.example.com', token: 't', shadowMode: false, fetch: h.fetch, sleep });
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
    ['503', { status: 503 }],
    ['timeout', { throws: Object.assign(new Error('timeout'), { name: 'TimeoutError' }) }],
  ])('a refusal (%s) leaves the merge request open, says so, and is asked once', async (_name, merge) => {
    const g = gitlab({ merge });
    const r = await g.provider.openChangeRequest(input);
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'unsupported_or_blocked', changeRequest: { id: '9' } });
    expect(g.merges()).toHaveLength(1);
    expect(g.seen.some(s => s.method === 'DELETE')).toBe(false);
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
  function github(o: { apiBaseUrl?: string; rules?: Answer; graphql?: Answer } = {}) {
    const h = host((method, url) => {
      const path = url.pathname.replace(/^\/api\/v3/, '');
      if (url.pathname.endsWith('/graphql')) {
        return o.graphql ?? { json: { data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: { enabledAt: '2026-01-01T00:00:00Z' } } } } } };
      }
      if (path === '/repos/grp/iac') return { json: { default_branch: 'main' } };
      if (path === '/repos/grp/iac/rules/branches/main') return o.rules ?? { json: protective };
      if (method === 'GET' && path === '/repos/grp/iac/git/ref/heads/main') return { json: { object: { sha: 'base' } } };
      if (method === 'GET' && path === '/repos/grp/iac/git/commits/base') return { json: { tree: { sha: 't0' } } };
      if (method === 'POST' && path === '/repos/grp/iac/git/trees') return { json: { sha: 't1' } };
      if (method === 'POST' && path === '/repos/grp/iac/git/commits') return { json: { sha: 'head123' } };
      if (method === 'POST' && path === '/repos/grp/iac/git/refs') return { json: {} };
      if (method === 'POST' && path === '/repos/grp/iac/pulls') return { json: { number: 4, node_id: 'PR_node', html_url: 'https://git.example.com/grp/iac/pull/4' } };
      return undefined;
    });
    const provider = createGithubGitOpsProvider({ apiBaseUrl: o.apiBaseUrl, token: 't', shadowMode: false, fetch: h.fetch, sleep });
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
  ])('%s leaves the pull request open and says so', async (_name, graphql) => {
    const g = github({ graphql });
    const r = await g.provider.openChangeRequest(input);
    expect(r).toMatchObject({ status: 'opened', autoMerge: 'unsupported_or_blocked', changeRequest: { id: '4' } });
    expect(r.warnings?.join()).not.toContain('clean status');
    expect(g.mutations()).toHaveLength(1);
    expect(g.seen.some(s => s.method === 'DELETE')).toBe(false);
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
