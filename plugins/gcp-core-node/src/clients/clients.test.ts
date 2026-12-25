import {
  createSimulatedBigQueryReader,
  createSimulatedCloudAssetClient,
  createSimulatedCloudIdentityGroupsClient,
  createSimulatedServiceUsageClient,
} from './index';

describe('simulated Cloud Identity groups', () => {
  it('follows nested groups and edits memberships', async () => {
    const c = createSimulatedCloudIdentityGroupsClient({
      'outer@example.com': ['inner@example.com'],
      'inner@example.com': ['Alice@example.com'],
    });
    expect(await c.listUserGroups('alice@example.com')).toEqual(['inner@example.com', 'outer@example.com']);
    expect(await c.isMember('outer@example.com', 'alice@example.com')).toBe(true);
    expect(await c.listMembers('outer@example.com')).toEqual([{ email: 'inner@example.com', roles: ['MEMBER'], type: 'GROUP' }]);
    await c.addMember('new@example.com', 'bob@example.com');
    await c.removeMember('inner@example.com', 'alice@example.com');
    expect(await c.isMember('outer@example.com', 'alice@example.com')).toBe(false);
    expect(await c.isMember('new@example.com', 'bob@example.com')).toBe(true);
  });
});

describe('simulated Cloud Identity: look-up of one direct membership', () => {
  const groups = { 'outer@example.com': ['inner@example.com'], 'inner@example.com': ['Alice@example.com'] };

  it('member, or absent from the direct members of a group it knows', async () => {
    const c = createSimulatedCloudIdentityGroupsClient(groups);
    expect(await c.lookupMember('Inner@example.com', 'alice@Example.com')).toEqual({ status: 'member' });
    // Nested: a member of a member is no direct member.
    expect(await c.lookupMember('outer@example.com', 'alice@example.com')).toEqual({ status: 'absent' });
    await c.removeMember('inner@example.com', 'alice@example.com');
    expect(await c.lookupMember('inner@example.com', 'alice@example.com')).toEqual({ status: 'absent' });
  });

  it('refuses a value that is no e-mail address, as the Google client does', async () => {
    const c = createSimulatedCloudIdentityGroupsClient(groups);
    for (const bad of ["x'@example.com", 'alice', '']) {
      await expect(c.lookupMember('inner@example.com', bad)).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      await expect(c.lookupMember(bad, 'alice@example.com')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    }
  });

  it('unknown, never absent, for a group it does not know or one the test denies', async () => {
    const c = createSimulatedCloudIdentityGroupsClient(groups);
    expect(await c.lookupMember('nobody@example.com', 'alice@example.com')).toEqual({ status: 'unknown', reason: 'group_not_found' });
    c.denied.add('inner@example.com');
    expect(await c.lookupMember('inner@example.com', 'alice@example.com')).toEqual({ status: 'unknown', reason: 'denied' });
  });
});

describe('simulated Service Usage', () => {
  it('enables and disables services', async () => {
    const c = createSimulatedServiceUsageClient({ p: ['b.googleapis.com'] });
    expect((await c.enableService('p', 'a.googleapis.com')).done).toBe(true);
    expect(await c.listEnabledServices('p')).toEqual(['a.googleapis.com', 'b.googleapis.com']);
    await c.disableService('p', 'b.googleapis.com');
    expect(await c.getServiceState('p', 'b.googleapis.com')).toBe('DISABLED');
  });
});

describe('simulated Cloud Asset', () => {
  it('filters IAM policies by principal and resources by type', async () => {
    const c = createSimulatedCloudAssetClient({
      policies: [
        { resource: '//cloudresourcemanager.googleapis.com/projects/p1', bindings: [{ role: 'roles/viewer', members: ['user:a@example.com'] }] },
        { resource: '//cloudresourcemanager.googleapis.com/projects/p2', bindings: [{ role: 'roles/viewer', members: ['user:b@example.com'] }] },
      ],
      resources: [
        { name: '//cloudresourcemanager.googleapis.com/projects/p1', assetType: 'cloudresourcemanager.googleapis.com/Project' },
        { name: '//storage.googleapis.com/b', assetType: 'storage.googleapis.com/Bucket' },
      ],
    });
    expect(await c.searchAllIamPolicies('organizations/ORG_ID', 'policy:user:a@example.com')).toHaveLength(1);
    expect(await c.searchAllResources('organizations/ORG_ID', { assetTypes: ['cloudresourcemanager.googleapis.com/Project'] })).toHaveLength(1);
  });
});

describe('simulated BigQuery', () => {
  it('routes SQL to a handler, passes params and refuses more than maxRows rows', async () => {
    const bq = createSimulatedBigQueryReader([{ match: /FROM usage/, rows: p => [{ n: p.n }, { n: 2 }] }]);
    expect(await bq.query({ sql: 'SELECT n FROM usage', params: { n: 1 } })).toEqual([{ n: 1 }, { n: 2 }]);
    await expect(bq.query({ sql: 'SELECT n FROM usage', params: { n: 1 }, maxRows: 1 })).rejects.toMatchObject({
      code: 'INVALID_REQUEST',
    });
    expect(await bq.query({ sql: 'SELECT 1' })).toEqual([]);
    expect(bq.calls).toHaveLength(3);
  });
});
