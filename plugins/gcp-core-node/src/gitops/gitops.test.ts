import {
  createSimulatedGitOpsProvider,
  deleteFileMutation,
  jsonFileMutation,
  planMutations,
  replaceFileMutation,
  stableJson,
  tfvarsSetMutation,
} from './index';

describe('mutations', () => {
  it('stableJson sorts keys recursively and ends with a newline', () => {
    expect(stableJson({ b: 1, a: { d: 1, c: [2, 1] } })).toBe(
      '{\n  "a": {\n    "c": [\n      2,\n      1\n    ],\n    "d": 1\n  },\n  "b": 1\n}\n',
    );
  });

  it('tfvarsSetMutation replaces an existing assignment or appends one', () => {
    const m = tfvarsSetMutation('x.tfvars', 'apis', ['a', 'b']);
    expect(m.apply('region = "eu"\napis = []\n')).toBe('region = "eu"\napis = ["a","b"]\n');
    expect(m.apply('region = "eu"')).toBe('region = "eu"\napis = ["a","b"]\n');
    expect(m.apply(undefined)).toBe('apis = ["a","b"]\n');
    expect(() => tfvarsSetMutation('x', 'bad key', 1)).toThrow();
  });

  it('planMutations chains mutations of a path and drops no-op files', async () => {
    const files = await planMutations(
      [
        jsonFileMutation('a.json', (o: any) => ({ ...o, x: 1 })),
        jsonFileMutation('a.json', (o: any) => ({ ...o, y: 2 })),
        jsonFileMutation('same.json', (o: any) => o),
        deleteFileMutation('gone.txt'),
      ],
      async p => ({ 'a.json': '{}', 'same.json': '{}\n', 'gone.txt': 'bye' })[p],
    );
    expect(files).toEqual([
      { path: 'a.json', before: '{}', after: '{\n  "x": 1,\n  "y": 2\n}\n' },
      { path: 'gone.txt', before: 'bye', after: null },
    ]);
  });
});

describe('simulated GitOps provider', () => {
  const input = {
    repository: 'platform/iac',
    branch: 'gcp-core/change-1',
    title: 'Enable API',
    description: 'Requested in Backstage',
    actorEmail: 'a@example.com',
    mutations: [jsonFileMutation('projects/demo.json', (o: any) => ({ ...o, apis: ['x'] }))],
  };

  it('opens a change request, reports success, and applies it on merge', async () => {
    const g = createSimulatedGitOpsProvider({ files: { 'platform/iac': { 'projects/demo.json': '{}' } } });
    const res = await g.openChangeRequest(input);
    expect(res.status).toBe('opened');
    expect(res.changeRequest).toEqual({
      repository: 'platform/iac',
      id: '1',
      url: 'https://git.example.com/platform/iac/-/merge_requests/1',
      branch: 'gcp-core/change-1',
    });
    expect(await g.getPipelineStatus(res.changeRequest!)).toEqual({ state: 'success', raw: 'success' });
    expect(await g.getChangeRequestState(res.changeRequest!)).toBe('open');
    g.merge(res.changeRequest!);
    expect(await g.getChangeRequestState(res.changeRequest!)).toBe('merged');
    expect(await g.readFile('platform/iac', 'projects/demo.json')).toBe('{\n  "apis": [\n    "x"\n  ]\n}\n');
    await expect(
      g.openChangeRequest({ ...input, mutations: [jsonFileMutation('other.json', () => ({ a: 1 }))] }),
    ).rejects.toThrow(/already exists/);
  });

  it('returns no_change when nothing changes and shadow_skip in shadow mode', async () => {
    const g = createSimulatedGitOpsProvider({ shadowMode: true });
    expect((await g.openChangeRequest({ ...input, mutations: [] })).status).toBe('no_change');
    const res = await g.openChangeRequest(input);
    expect(res.status).toBe('shadow_skip');
    expect(res.files).toHaveLength(1);
    expect(g.requests).toHaveLength(0);
  });
});

describe('simulated GitOps file versions', () => {
  it('gives each file the SHA of the last commit that changed it', async () => {
    const g = createSimulatedGitOpsProvider({ files: { 'org/iac': { 'a.json': '{}', 'b.json': '[]' } } });
    const a0 = await g.readFileVersion('org/iac', 'a.json');
    expect(a0).toEqual({ content: '{}', commitSha: expect.stringMatching(/^[0-9a-f]{40}$/), version: expect.stringMatching(/^[0-9a-f]{40}$/) });
    expect((await g.readFileVersion('org/iac', 'b.json'))!.commitSha).toBe(a0!.commitSha);
    const r = await g.openChangeRequest({
      repository: 'org/iac',
      branch: 'b1',
      title: 't',
      description: 'd',
      mutations: [replaceFileMutation('a.json', '{"x":1}')],
      actorEmail: 'a@example.com',
    });
    g.merge(r.changeRequest!);
    const a1 = await g.readFileVersion('org/iac', 'a.json');
    expect(a1!.content).toBe('{"x":1}');
    expect(a1!.commitSha).not.toBe(a0!.commitSha);
    expect((await g.readFileVersion('org/iac', 'b.json'))!.commitSha).toBe(a0!.commitSha);
    expect(await g.readFileVersion('org/iac', 'missing')).toBeUndefined();
  });
});
