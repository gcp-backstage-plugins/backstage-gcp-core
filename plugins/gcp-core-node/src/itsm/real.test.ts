import { expectInert, HOSTILE } from '../helpers/inertText.testUtils';
import { createHmac } from 'node:crypto';
import type { ItsmRecordInput } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { FetchLike } from '../auth/http';
import { createGithubIssueItsmHook, createGitlabIssueItsmHook, createJiraItsmHook, createWebhookItsmHook } from './real';

// A script URL a hostile provider could return (built so linters do not flag the test itself).
const SCRIPT_URL = ['java', 'script:alert(1)'].join('');
// A project id with digits (they used to be broken by the inert-text rules).
const PID = 'demo-project-001';

const input: ItsmRecordInput = {
  plugin: 'gcp-api-allowlist',
  action: 'api.toggle',
  actorEmail: 'dev@example.com',
  projectId: 'demo-search-dev',
  summary: 'Enable bigquery.googleapis.com',
  details: { service: 'bigquery.googleapis.com', enabled: true },
  externalUrl: 'https://git.example.com/mr/1',
};

function fake(reply: (url: URL, init: any) => { status: number; json?: unknown }) {
  const seen: Array<{ url: URL; method: string; headers: Record<string, string>; body?: string }> = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({ url: new URL(url), method: init.method, headers: init.headers, body: init.body });
    const r = reply(new URL(url), init);
    const text = r.json === undefined ? '' : JSON.stringify(r.json);
    return { status: r.status, ok: r.status < 300, text: async () => text };
  };
  return { fetch, seen };
}

describe('Jira hooks', () => {
  it('Data Center: API 2, bearer token, plain-text description', async () => {
    const { fetch, seen } = fake(() => ({ status: 201, json: { id: '1', key: 'CHG-7' } }));
    const hook = createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com/', projectKey: 'CHG', issueType: 'Change', authType: 'bearer', token: 'pat', fetch });
    expect(await hook.recordEvent(input)).toEqual({ status: 'recorded', ticketKey: 'CHG-7', ticketUrl: 'https://jira.example.com/browse/CHG-7' });
    expect(seen[0].url.toString()).toBe('https://jira.example.com/rest/api/2/issue');
    expect(seen[0].headers.authorization).toBe('Bearer pat');
    const body = JSON.parse(seen[0].body!);
    expect(body.fields.project).toEqual({ key: 'CHG' });
    expect(body.fields.issuetype).toEqual({ name: 'Change' });
    expect(body.fields.summary).toBe('[gcp-api-allowlist] demo-search-dev: Enable bigquery.googleapis.com');
    expect(body.fields.description).toContain('service: bigquery.googleapis.com');
    expect(body.fields.description).toContain('Actor: dev@example.com');
  });

  it('optional transition after creation; a failed transition keeps the ticket and adds a warning', async () => {
    for (const transitionStatus of [204, 400]) {
      const { fetch, seen } = fake(url => (url.pathname.endsWith('/transitions') ? { status: transitionStatus } : { status: 201, json: { key: 'CHG-7' } }));
      const hook = createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'CHG', authType: 'bearer', token: 'pat', transitionId: '31', fetch });
      const r = await hook.recordEvent(input);
      expect(seen[1].url.pathname).toBe('/rest/api/2/issue/CHG-7/transitions');
      expect(JSON.parse(seen[1].body!)).toEqual({ transition: { id: '31' } });
      expect(r).toMatchObject({ status: 'recorded', ticketKey: 'CHG-7' });
      expect(r.warnings).toEqual(transitionStatus === 204 ? undefined : ['transition not applied (UPSTREAM_ERROR)']);
    }
  });

  it('Cloud: API 3, basic auth, description in Atlassian Document Format', async () => {
    const { fetch, seen } = fake(() => ({ status: 201, json: { key: 'OPS-1' } }));
    const hook = createJiraItsmHook({ flavor: 'cloud', baseUrl: 'https://jira.example.com', projectKey: 'OPS', authType: 'basic', email: 'bot@example.com', token: 'tok', fetch });
    await hook.recordEvent(input);
    expect(seen[0].url.pathname).toBe('/rest/api/3/issue');
    expect(seen[0].headers.authorization).toBe(`Basic ${Buffer.from('bot@example.com:tok').toString('base64')}`);
    const body = JSON.parse(seen[0].body!);
    expect(body.fields.issuetype).toEqual({ name: 'Task' });
    expect(body.fields.description.type).toBe('doc');
    expect(body.fields.description.content[0]).toEqual({ type: 'paragraph', content: [{ type: 'text', text: 'Enable bigquery.googleapis.com' }] });
  });

  it('never throws: an HTTP failure is `failed` with a short reason and no response body', async () => {
    const { fetch } = fake(() => ({ status: 400, json: { errors: { secret: 'leak' } } }));
    const hook = createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'CHG', authType: 'bearer', token: 't', fetch });
    const r = await hook.recordEvent(input);
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/HTTP 400/);
    expect(JSON.stringify(r)).not.toContain('leak');
  });
});

describe('ITSM failure text', () => {
  it('a failure carries the suite code and HTTP status only, never the error text', async () => {
    const failing: FetchLike = async () => {
      throw new Error('connect to https://bot:hunter2@jira.example.com?token=t0k refused');
    };
    const hook = createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'CHG', authType: 'bearer', token: 't', fetch: failing });
    expect(await hook.recordEvent(input)).toEqual({ status: 'failed', error: 'INTERNAL' });
    const { fetch } = fake(() => ({ status: 400 }));
    const h2 = createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'CHG', authType: 'bearer', token: 't', fetch });
    expect(await h2.recordEvent(input)).toEqual({ status: 'failed', error: 'UPSTREAM_ERROR (HTTP 400)' });
  });
});

describe('GitLab and GitHub issue hooks', () => {
  it('GitLab: project path encoded, PRIVATE-TOKEN, comma-separated labels', async () => {
    const { fetch, seen } = fake(() => ({ status: 201, json: { iid: 12, web_url: 'https://gitlab.example.com/g/p/-/issues/12' } }));
    const hook = createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'grp/sub/proj', token: 'glpat', labels: ['gcp-change', 'audit'], fetch });
    expect(await hook.recordEvent(input)).toEqual({ status: 'recorded', ticketKey: 'grp/sub/proj#12', ticketUrl: 'https://gitlab.example.com/g/p/-/issues/12' });
    expect(seen[0].url.toString()).toBe('https://gitlab.example.com/api/v4/projects/grp%2Fsub%2Fproj/issues');
    expect(seen[0].headers['private-token']).toBe('glpat');
    expect(JSON.parse(seen[0].body!).labels).toBe('gcp-change,audit');
  });

  it('GitHub: REST headers, labels array', async () => {
    const { fetch, seen } = fake(() => ({ status: 201, json: { number: 5, html_url: 'https://git.example.com/o/r/issues/5' } }));
    const hook = createGithubIssueItsmHook({ repository: 'o/r', token: 'ghp', labels: ['gcp-change'], fetch });
    expect(await hook.recordEvent(input)).toEqual({ status: 'recorded', ticketKey: 'o/r#5', ticketUrl: 'https://git.example.com/o/r/issues/5' });
    expect(seen[0].url.toString()).toBe('https://api.github.com/repos/o/r/issues');
    expect(seen[0].headers).toMatchObject({ authorization: 'Bearer ghp', accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' });
    expect(JSON.parse(seen[0].body!).labels).toEqual(['gcp-change']);
  });

  it('refuses a malformed repository at construction', () => {
    expect(() => createGithubIssueItsmHook({ repository: 'o/r/../x', token: 't' })).toThrow(/owner\/repo/);
  });
});

describe('ITSM ticket text from user input', () => {
  const hostile = { ...input, summary: '/close @org/admins fixes #3', details: { reason: HOSTILE } };
  it('GitLab issue: title and description cannot run quick actions or mention', async () => {
    const { fetch, seen } = fake(() => ({ status: 201, json: { iid: 1, web_url: 'https://gitlab.example.com/g/p/-/issues/1' } }));
    await createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't', fetch }).recordEvent(hostile);
    const body = JSON.parse(seen[0].body!);
    expectInert(body.title, 255);
    expectInert(body.description, 10_000);
    expect(body.description).toMatch(/^`{3,}text\n/);
  });
  it('GitHub issue: title and body cannot mention or close', async () => {
    const { fetch, seen } = fake(() => ({ status: 201, json: { number: 1, html_url: 'https://git.example.com/o/r/issues/1' } }));
    await createGithubIssueItsmHook({ repository: 'o/r', token: 't', fetch }).recordEvent(hostile);
    const body = JSON.parse(seen[0].body!);
    expectInert(body.title, 255);
    expectInert(body.body, 10_000);
    expect(body.body).toMatch(/^`{3,}text\n/);
  });
  it('a plugin field outside its strict format is refused before any call, never rewritten', async () => {
    const bad: Array<Partial<ItsmRecordInput>> = [
      { plugin: '@org/admins' },
      { action: '/merge' },
      { projectId: 'Closes #9' },
      { actorEmail: '@alice' },
      // Markdown that would render outside the fence (fact lines, "Requested by")
      { actorEmail: '[x](//evil.example)' },
      { projectId: '![x](//evil.example/p.png)' },
      { action: 'www.evil.example' },
      { plugin: '<a href=//evil.example>x</a>' },
    ];
    for (const field of bad) {
      for (const make of [
        (f: FetchLike) => createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't', fetch: f }),
        (f: FetchLike) => createGithubIssueItsmHook({ repository: 'o/r', token: 't', fetch: f }),
        (f: FetchLike) => createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'C', authType: 'bearer', token: 't', fetch: f }),
      ]) {
        const { fetch, seen } = fake(() => ({ status: 201, json: {} }));
        expect(await make(fetch).recordEvent({ ...input, ...field })).toEqual({ status: 'failed', error: 'INVALID_REQUEST' });
        expect(seen).toHaveLength(0);
      }
    }
  });
  it('plugin fields are written as they are: title and fact lines keep project ids, e-mails and dates intact', async () => {
    const trusted = {
      ...input,
      projectId: PID,
      actorEmail: 'dev2@example.com',
      summary: 'Budget exception request for demo-project-001: 500 until 2026-12-31',
      details: { requestId: 'demo-project-001', by: 'dev2@example.com' },
    };
    const { fetch, seen } = fake(() => ({ status: 201, json: { iid: 1, web_url: 'https://gitlab.example.com/g/p/-/issues/1' } }));
    await createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't', fetch }).recordEvent(trusted);
    const body = JSON.parse(seen[0].body!);
    expect(body.title).toBe('[gcp-api-allowlist] demo-project-001: Budget exception request for demo-project-001: 500 until 2026-12-31');
    const lines: string[] = body.description.split('\n');
    expect(lines).toEqual(expect.arrayContaining(['Plugin: gcp-api-allowlist', 'Action: api.toggle', 'Project: demo-project-001', 'Actor: dev2@example.com']));
    expect(body.description).toContain('requestId: demo-project-001');
    expect(body.description).toContain('by: dev2@example.com');
    const { fetch: f2, seen: s2 } = fake(() => ({ status: 201, json: { key: 'C-1' } }));
    await createJiraItsmHook({ flavor: 'cloud', baseUrl: 'https://jira.example.com', projectKey: 'C', authType: 'basic', email: 'bot@example.com', token: 't', fetch: f2 }).recordEvent(trusted);
    const fields = JSON.parse(s2[0].body!).fields;
    expect(fields.summary).toBe('[gcp-api-allowlist] demo-project-001: Budget exception request for demo-project-001: 500 until 2026-12-31');
    expect(JSON.stringify(fields.description)).toContain('"Project: demo-project-001"');
  });
  it('Jira: user text is capped and Data Center wiki mentions are not formed', async () => {
    const { fetch, seen } = fake(() => ({ status: 201, json: { key: 'C-1' } }));
    await createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'C', issueType: 'Task', authType: 'bearer', token: 't', fetch }).recordEvent({
      ...hostile,
      details: { reason: `[~admin] ${HOSTILE}` },
    });
    const f = JSON.parse(seen[0].body!).fields;
    expect(f.description.length).toBeLessThanOrEqual(10_000);
    expect(f.description).not.toContain('[~admin]');
    expect(f.summary.length).toBeLessThanOrEqual(255);
  });
  it('the title is at most 250 characters, plugin and project included', async () => {
    const long = { ...input, summary: 'x'.repeat(1000) };
    const { fetch, seen } = fake(() => ({ status: 201, json: { iid: 1, number: 1, key: 'C-1' } }));
    await createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't', fetch }).recordEvent(long);
    await createGithubIssueItsmHook({ repository: 'o/r', token: 't', fetch }).recordEvent(long);
    await createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'C', authType: 'bearer', token: 't', fetch }).recordEvent(long);
    const titles = seen.map(s => JSON.parse(s.body!)).map(b => b.title ?? b.fields.summary);
    expect(titles).toHaveLength(3);
    for (const t of titles) {
      expect(t).toHaveLength(250);
      expect(t.startsWith('[gcp-api-allowlist] demo-search-dev: xxx')).toBe(true);
    }
  });

  it('every body keeps the trusted values inside the user text (Jira Cloud, Jira Data Center, GitLab, GitHub)', async () => {
    const trusted = { ...input, projectId: PID, actorEmail: 'dev2@example.com', summary: 'For demo-project-001 by dev2@example.com', details: {} };
    const { fetch, seen } = fake(() => ({ status: 201, json: { iid: 1, number: 1, key: 'C-1' } }));
    await createJiraItsmHook({ flavor: 'cloud', baseUrl: 'https://jira.example.com', projectKey: 'C', authType: 'basic', email: 'bot@example.com', token: 't', fetch }).recordEvent(trusted);
    await createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'C', authType: 'bearer', token: 't', fetch }).recordEvent(trusted);
    await createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't', fetch }).recordEvent(trusted);
    await createGithubIssueItsmHook({ repository: 'o/r', token: 't', fetch }).recordEvent(trusted);
    const [cloud, dc, gl, gh] = seen.map(s => JSON.parse(s.body!));
    expect(JSON.stringify(cloud.fields.description)).toContain('"For demo-project-001 by dev2@example.com"');
    expect(dc.fields.description.split('\n')).toContain('For demo-project-001 by dev2@example.com');
    expect(gl.description.split('\n')).toContain('For demo-project-001 by dev2@example.com');
    expect(gh.body.split('\n')).toContain('For demo-project-001 by dev2@example.com');
  });

  it('a project id shaped like an issue reference (gh-123) is never written as one', async () => {
    const ref = { ...input, projectId: 'gh-123456', summary: 'About gh-123456', details: {} };
    const { fetch, seen } = fake(() => ({ status: 201, json: { iid: 1, number: 1, key: 'C-1' } }));
    await createGithubIssueItsmHook({ repository: 'o/r', token: 't', fetch }).recordEvent(ref);
    await createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'C', authType: 'bearer', token: 't', fetch }).recordEvent(ref);
    const [gh, dc] = seen.map(s => JSON.parse(s.body!));
    for (const text of [gh.title, gh.body, dc.fields.summary, dc.fields.description]) {
      expect(text).not.toMatch(/\b[a-z]+-\d/i);
      expect(text.replace(/\u200B/g, '')).toContain('gh-123456');
    }
    expect(gh.body.split('\n')).toContain('Project: gh-\u200B123456');
  });

  it('by default, a gh-<digits> word inside a project id is broken, an ordinary id or e-mail is written byte for byte', async () => {
    const ref = { ...input, projectId: 'demo-gh-123', actorEmail: 'ops-12@example.com', summary: 'About demo-gh-123 by ops-12@example.com', details: {} };
    const { fetch, seen } = fake(() => ({ status: 201, json: { iid: 1, number: 1, key: 'C-1' } }));
    await createGithubIssueItsmHook({ repository: 'o/r', token: 't', fetch }).recordEvent(ref);
    await createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'C', authType: 'bearer', token: 't', fetch }).recordEvent(ref);
    for (const body of seen.map(s => JSON.parse(s.body!))) {
      for (const text of [body.title ?? body.fields.summary, body.body ?? body.fields.description]) {
        expect(text).not.toMatch(/gh-\d/i);
        expect(text.replace(/\u200B/g, '')).toContain('demo-gh-123');
      }
      expect(body.body ?? body.fields.description).toContain('Actor: ops-12@example.com');
    }
  });

  it.each([[['OPS']], [['*']]])('with reference prefixes %j, a matching e-mail is broken in every body', async prefixes => {
    const ref = { ...input, projectId: PID, actorEmail: 'ops-12@example.com', summary: 'By ops-12@example.com', details: {} };
    const { fetch, seen } = fake(() => ({ status: 201, json: { iid: 1, number: 1, key: 'C-1' } }));
    await createGithubIssueItsmHook({ repository: 'o/r', token: 't', fetch, referencePrefixes: prefixes }).recordEvent(ref);
    await createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't', fetch, referencePrefixes: prefixes }).recordEvent(ref);
    await createJiraItsmHook({ flavor: 'cloud', baseUrl: 'https://jira.example.com', projectKey: 'C', authType: 'basic', email: 'bot@example.com', token: 't', fetch, referencePrefixes: prefixes }).recordEvent(ref);
    for (const body of seen.map(s => JSON.stringify(JSON.parse(s.body!)))) {
      expect(body).not.toMatch(/ops-\d/i);
      expect(body.replace(/\u200B/g, '')).toContain('ops-12@example.com');
    }
    // Only `*` breaks the ordinary project id.
    expect(JSON.stringify(seen.map(s => s.body)).includes('demo-project-001')).toBe(prefixes[0] !== '*');
  });

  it('details lines are written as `key: value`, with no mark before them (git reads no trailer in a ticket)', async () => {
    const { fetch, seen } = fake(() => ({ status: 201, json: { key: 'C-1' } }));
    await createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'C', authType: 'bearer', token: 't', fetch }).recordEvent({
      ...input,
      summary: 'feat: enable bigquery',
    });
    const f = JSON.parse(seen[0].body!).fields;
    expect(f.summary).toBe('[gcp-api-allowlist] demo-search-dev: feat: enable bigquery');
    expect(f.description.split('\n')).toEqual(expect.arrayContaining(['feat: enable bigquery', 'service: bigquery.googleapis.com', 'enabled: true']));
  });
  it('Jira Data Center: the user text is one {noformat} block the text cannot close, then the facts', async () => {
    const { fetch, seen } = fake(() => ({ status: 201, json: { key: 'C-1' } }));
    await createJiraItsmHook({ flavor: 'dc', baseUrl: 'https://jira.example.com', projectKey: 'C', authType: 'bearer', token: 't', fetch }).recordEvent({
      ...input,
      summary: 'x {noformat} [label|https://evil.example.com] {html}<b>y</b>{html}',
    });
    const d: string = JSON.parse(seen[0].body!).fields.description;
    expect(d.startsWith('{noformat}\n')).toBe(true);
    expect(d.match(/\{noformat\}/g)).toHaveLength(2);
    expect(d).not.toMatch(/\{html\}|\[label\|/);
    expect(d.split('{noformat}')[2]).toContain('Plugin: gcp-api-allowlist');
  });
});

describe('webhook hook', () => {
  it('signs the exact body with HMAC-SHA256 and the timestamp, accepts a text answer', async () => {
    const { fetch, seen } = fake(() => ({ status: 200 }));
    const hook = createWebhookItsmHook({ url: 'https://hooks.example.com/x', secret: 's3cret', fetch, now: () => 1700000000000 });
    expect(await hook.recordEvent(input)).toEqual({ status: 'recorded' });
    const sent = seen[0];
    // test: the made-up key given to the hook above
    // nosemgrep: javascript.lang.security.audit.hardcoded-hmac-key.hardcoded-hmac-key
    const expected = createHmac('sha256', 's3cret').update(`1700000000.${sent.body}`).digest('hex');
    expect(sent.headers['x-gcp-core-timestamp']).toBe('1700000000');
    expect(sent.headers['x-gcp-core-signature']).toBe(`sha256=${expected}`);
    expect(JSON.parse(sent.body!)).toMatchObject({ plugin: 'gcp-api-allowlist', projectId: 'demo-search-dev', timestamp: '2023-11-14T22:13:20.000Z' });
  });

  it('takes a ticket reference from a JSON answer', async () => {
    const { fetch } = fake(() => ({ status: 200, json: { ticketKey: 'CHG-1', ticketUrl: 'https://itsm.example.com/CHG-1' } }));
    expect(await createWebhookItsmHook({ url: 'https://hooks.example.com/x', fetch }).recordEvent(input)).toEqual({
      status: 'recorded',
      ticketKey: 'CHG-1',
      ticketUrl: 'https://itsm.example.com/CHG-1',
    });
  });
});

describe('links returned by the tracker are kept only when they are https', () => {
  const evil = SCRIPT_URL;
  it('GitLab web_url, GitHub html_url and a webhook ticketUrl', async () => {
    const gl = fake(() => ({ status: 201, json: { iid: 1, web_url: evil } }));
    expect(await createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't', fetch: gl.fetch }).recordEvent(input)).toEqual({
      status: 'recorded',
      ticketKey: 'g/p#1',
    });
    const gh = fake(() => ({ status: 201, json: { number: 2, html_url: 'http://evil.example.com/x' } }));
    expect((await createGithubIssueItsmHook({ repository: 'o/r', token: 't', fetch: gh.fetch }).recordEvent(input)).ticketUrl).toBeUndefined();
    const gl2 = fake(() => ({ status: 201, json: { iid: 1 } }));
    await createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't', fetch: gl2.fetch }).recordEvent({ ...input, externalUrl: evil });
    expect(JSON.parse(gl2.seen[0].body!).description).not.toContain('Change:');
    const gl3 = fake(() => ({ status: 201, json: { iid: 1 } }));
    await createGitlabIssueItsmHook({ baseUrl: 'https://gitlab.example.com', project: 'g/p', token: 't', fetch: gl3.fetch }).recordEvent(input);
    expect(JSON.parse(gl3.seen[0].body!).description).toContain('Change: https://git.example.com/mr/1');
    const wh = fake(() => ({ status: 200, json: { ticketKey: 'T-1', ticketUrl: evil } }));
    expect(await createWebhookItsmHook({ url: 'https://hooks.example.com/x', fetch: wh.fetch }).recordEvent(input)).toEqual({ status: 'recorded', ticketKey: 'T-1' });
  });
});

