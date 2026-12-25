import { ConfigReader } from '@backstage/config';
import { mockServices } from '@backstage/backend-test-utils';
import type { AuditEntry } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { createSimulatedAuth } from '../auth/adc';
import type { FetchLike } from '../auth/http';
import {
  createSimulatedBigQueryReader,
  createSimulatedCloudAssetClient,
  createSimulatedCloudIdentityGroupsClient,
  createSimulatedServiceUsageClient,
} from '../clients';
import type { AuditLog } from '../helpers/audit';
import { shadowWrite } from '../helpers/shadowWrite';
import { createGcpCoreService } from './index';
import { CLIENT_WRITE_METHODS } from './shadowProviders';

const memoryAudit = () => {
  const rows: AuditEntry[] = [];
  const audit = { append: async (e: AuditEntry) => void rows.push(e) } as unknown as AuditLog;
  return { rows, audit };
};

const answer = (url: string, fallback: object) => {
  if (url.includes('groups:lookup')) return { name: 'groups/g1' };
  if (url.includes('memberships:lookup')) return { name: 'groups/g1/memberships/m1' };
  if (url.endsWith('/memberships/m1')) return { name: 'groups/g1/memberships/m1', roles: [{ name: 'MEMBER' }] };
  return fallback;
};

/** A Google that answers reads and fails the test on any write (anything but GET). */
function readOnlyGoogle() {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    if (init.method !== 'GET') throw new Error(`REAL WRITE REACHED GOOGLE: ${init.method} ${url}`);
    const json = answer(url, {});
    return { status: 200, ok: true, text: async () => JSON.stringify(json) };
  };
  return { fetch, calls };
}

/** A Google that accepts every request, to prove a live call really goes out. */
function openGoogle() {
  const calls: string[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push(`${init.method} ${url}`);
    const json = answer(url, { name: 'operations/op1', done: true });
    return { status: 200, ok: true, text: async () => JSON.stringify(json) };
  };
  return { fetch, calls };
}

function build(gcpCore: object, extra: { fetch?: FetchLike; overrides?: object } = {}) {
  const logger = mockServices.logger.mock();
  const { rows, audit } = memoryAudit();
  const core = createGcpCoreService({
    config: new ConfigReader({ gcpCore: { clients: { mode: 'google' }, ...gcpCore } }),
    logger,
    fetch: extra.fetch,
    overrides: { auth: createSimulatedAuth(), audit, ...extra.overrides } as any,
  });
  return { core, logger, rows };
}

const writes = async (core: ReturnType<typeof build>['core']) => {
  await core.clients.cloudIdentityGroups.addMember('team@example.com', 'alice@example.com');
  await core.clients.cloudIdentityGroups.removeMember('team@example.com', 'alice@example.com');
  await core.clients.serviceUsage.enableService('demo-a', 'run.googleapis.com');
  await core.clients.serviceUsage.disableService('demo-a', 'run.googleapis.com');
};

describe('GcpCoreService.clients: shadow mode holds back every write', () => {
  it('sends no request for any write method, audits each as shadow_skip, and keeps the reads live', async () => {
    const google = readOnlyGoogle();
    const { core, rows } = build({ shadowMode: true }, { fetch: google.fetch });
    await writes(core);
    expect(google.calls).toEqual([]);
    expect(rows.map(r => [r.action, r.target, r.dryRun, r.details?.outcome])).toEqual([
      ['gcpcore.clients.cloud_identity_groups.add_member', 'team@example.com', true, 'shadow_skip'],
      ['gcpcore.clients.cloud_identity_groups.remove_member', 'team@example.com', true, 'shadow_skip'],
      ['gcpcore.clients.service_usage.enable', 'demo-a', true, 'shadow_skip'],
      ['gcpcore.clients.service_usage.disable', 'demo-a', true, 'shadow_skip'],
    ]);
    // Reads are not held back.
    await core.clients.serviceUsage.listEnabledServices('demo-a');
    expect(google.calls.length).toBe(1);
    expect(google.calls[0]).toMatch(/^GET /);
  });

  it('a shadowed direct write is made visible: a warning names the action and the older gcp-core-node a caller may run', async () => {
    const { core, logger } = build({ shadowMode: true }, { fetch: readOnlyGoogle().fetch });
    await core.clients.cloudIdentityGroups.addMember('team@example.com', 'alice@example.com');
    const call = (logger.warn as jest.Mock).mock.calls.find(c => /older gcp-core-node/.test(c[0]));
    expect(call).toBeDefined();
    expect(call![1]).toMatchObject({ action: 'gcpcore.clients.cloud_identity_groups.add_member' });
    expect(JSON.stringify(call)).not.toMatch(/alice|team@/);
  });

  it('no such warning out of shadow mode', async () => {
    const { core, logger } = build({ shadowMode: false }, { fetch: openGoogle().fetch });
    await core.clients.cloudIdentityGroups.addMember('team@example.com', 'alice@example.com');
    expect((logger.warn as jest.Mock).mock.calls.filter(c => /older gcp-core-node/.test(c[0]))).toEqual([]);
  });

  it('the skipped Service Usage writes still return an operation, marked as not executed', async () => {
    const { core } = build({ shadowMode: true }, { fetch: readOnlyGoogle().fetch });
    const op = await core.clients.serviceUsage.enableService('demo-a', 'run.googleapis.com');
    expect(op).toMatchObject({ done: true });
    expect(op.name).toMatch(/shadow/);
  });

  it('the audit row carries no member address beyond the group target and no payload', async () => {
    const { core, rows } = build({ shadowMode: true }, { fetch: readOnlyGoogle().fetch });
    await core.clients.cloudIdentityGroups.addMember('team@example.com', 'alice@example.com');
    expect(rows[0]!.actor).toBe('system:gcp-core');
    expect(JSON.stringify(rows[0]!.details)).not.toMatch(/token|body/i);
  });

  it('an override client is wrapped too, whatever it is', async () => {
    const overrideClients = {
      cloudIdentityGroups: { ...createSimulatedCloudIdentityGroupsClient(), addMember: jest.fn(), removeMember: jest.fn() },
      serviceUsage: { ...createSimulatedServiceUsageClient(), enableService: jest.fn(), disableService: jest.fn() },
    };
    const { core, rows } = build({ shadowMode: true, clients: { mode: 'simulated' } }, { overrides: { clients: overrideClients } });
    await writes(core);
    expect(overrideClients.cloudIdentityGroups.addMember).not.toHaveBeenCalled();
    expect(overrideClients.cloudIdentityGroups.removeMember).not.toHaveBeenCalled();
    expect(overrideClients.serviceUsage.enableService).not.toHaveBeenCalled();
    expect(overrideClients.serviceUsage.disableService).not.toHaveBeenCalled();
    expect(rows).toHaveLength(4);
  });

  it('an override that is a class instance (prototype methods, private fields) keeps working, reads included', async () => {
    class InHouse {
      #members = new Set(['alice@example.com']);
      async listMembers() {
        return [];
      }
      async listUserGroups() {
        return [];
      }
      async isMember(_g: string, m: string) {
        return this.#members.has(m);
      }
      addMember = jest.fn(async () => undefined);
      removeMember = jest.fn(async () => undefined);
    }
    const { core, rows } = build({ shadowMode: true, clients: { mode: 'simulated' } }, { overrides: { clients: { cloudIdentityGroups: new InHouse() } } });
    expect(await core.clients.cloudIdentityGroups.isMember('g@example.com', 'alice@example.com')).toBe(true);
    await core.clients.cloudIdentityGroups.addMember('g@example.com', 'bob@example.com');
    expect(rows).toHaveLength(1);
  });

  it('built-in simulated clients (no Google involved) are left unwrapped, like the log and simulated providers', async () => {
    const { core, rows } = build({ shadowMode: true, clients: { mode: 'simulated' } });
    await core.clients.cloudIdentityGroups.addMember('team@example.com', 'alice@example.com');
    expect(await core.clients.cloudIdentityGroups.isMember('team@example.com', 'alice@example.com')).toBe(true);
    expect(rows).toEqual([]);
  });
});

describe('GcpCoreService.clients: out of shadow mode the write goes out and is audited', () => {
  it('executes each write once and audits it as executed', async () => {
    const google = openGoogle();
    const { core, rows } = build({ shadowMode: false }, { fetch: google.fetch });
    await writes(core);
    expect(google.calls.filter(c => !c.startsWith('GET'))).toHaveLength(4);
    expect(rows.map(r => [r.dryRun, r.details?.outcome])).toEqual([
      [false, 'executed'],
      [false, 'executed'],
      [false, 'executed'],
      [false, 'executed'],
    ]);
  });

  it('a failing write is audited as failed and the error reaches the caller', async () => {
    const addMember = jest.fn(async () => Promise.reject(new Error('boom')));
    const { core, rows } = build(
      { shadowMode: false, clients: { mode: 'simulated' } },
      { overrides: { clients: { cloudIdentityGroups: { ...createSimulatedCloudIdentityGroupsClient(), addMember } } } },
    );
    await expect(core.clients.cloudIdentityGroups.addMember('team@example.com', 'a@example.com')).rejects.toThrow('boom');
    expect(rows[0]).toMatchObject({ dryRun: false, details: expect.objectContaining({ outcome: 'failed' }) });
  });

  it('an audit failure after an executed write does not hide the result nor invite a retry', async () => {
    const enableService = jest.fn(async () => ({ name: 'operations/o1', done: true }));
    const { core, logger } = build(
      { shadowMode: false, clients: { mode: 'simulated' } },
      { overrides: { clients: { serviceUsage: { ...createSimulatedServiceUsageClient(), enableService } }, audit: { append: async () => Promise.reject(new Error('db down')) } } },
    );
    expect(await core.clients.serviceUsage.enableService('demo-a', 's')).toEqual({ name: 'operations/o1', done: true });
    expect(enableService).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('a caller that already wraps the client call in shadowWrite() (sibling plugins)', () => {
  const sibling = (core: ReturnType<typeof build>['core'], siblingAudit: AuditLog, shadowMode: boolean) =>
    shadowWrite({
      shadowMode,
      logger: mockServices.logger.mock(),
      audit: siblingAudit,
      action: 'gca.license.assign',
      target: 'alice@example.com',
      actor: 'bob@example.com',
      write: () => core.clients.cloudIdentityGroups.addMember('team@example.com', 'alice@example.com'),
    });

  it('shadow mode off: one real call, one audit entry (the caller\'s), no second record from the core', async () => {
    const google = openGoogle();
    const { core, rows: coreRows } = build({ shadowMode: false }, { fetch: google.fetch });
    const mine = memoryAudit();
    const r = await sibling(core, mine.audit, false);
    expect(r.executed).toBe(true);
    expect(google.calls.filter(c => c.startsWith('POST'))).toHaveLength(1);
    expect(mine.rows).toHaveLength(1);
    expect(coreRows).toEqual([]);
  });

  it('caller in shadow mode: the write is never reached, the caller records the only entry', async () => {
    const google = readOnlyGoogle();
    const { core, rows: coreRows } = build({ shadowMode: true }, { fetch: google.fetch });
    const mine = memoryAudit();
    expect(await sibling(core, mine.audit, true)).toEqual({ executed: false, outcome: 'shadow_skip' });
    expect(google.calls).toEqual([]);
    expect(mine.rows).toHaveLength(1);
    expect(coreRows).toEqual([]);
  });

  it('mixed settings fail closed: core shadow on, caller\'s off: no request is sent and the core refuses with CONFIG_INVALID', async () => {
    const google = readOnlyGoogle();
    const { core, rows: coreRows, logger } = build({ shadowMode: true }, { fetch: google.fetch });
    const mine = memoryAudit();
    const err = await sibling(core, mine.audit, false).catch(e => e);
    expect(google.calls).toEqual([]);
    expect(err).toMatchObject({ name: 'GcpCoreError', code: 'CONFIG_INVALID', status: 500 });
    expect(err.message).toMatch(/gcpCore\.shadowMode/);
    expect(JSON.stringify(err.details)).not.toMatch(/alice|team@/);
    // The caller's own boundary records the single entry, as a failed write; the core adds none.
    expect(mine.rows).toHaveLength(1);
    expect(mine.rows[0]).toMatchObject({ dryRun: false, details: expect.objectContaining({ outcome: 'failed' }) });
    expect(coreRows).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/shadowMode/), expect.anything());
  });

  it('mixed settings fail closed for every write method, not only addMember', async () => {
    const google = readOnlyGoogle();
    const { core } = build({ shadowMode: true }, { fetch: google.fetch });
    const inside = (write: () => Promise<unknown>) =>
      shadowWrite({ shadowMode: false, logger: mockServices.logger.mock(), action: 'x.y', target: 't', actor: 'system:test', write }).catch(e => e);
    const errors = await Promise.all([
      inside(() => core.clients.cloudIdentityGroups.addMember('team@example.com', 'a@example.com')),
      inside(() => core.clients.cloudIdentityGroups.removeMember('team@example.com', 'a@example.com')),
      inside(() => core.clients.serviceUsage.enableService('demo-a', 'run.googleapis.com')),
      inside(() => core.clients.serviceUsage.disableService('demo-a', 'run.googleapis.com')),
    ]);
    expect(errors.map(e => e.code)).toEqual(['CONFIG_INVALID', 'CONFIG_INVALID', 'CONFIG_INVALID', 'CONFIG_INVALID']);
    expect(google.calls).toEqual([]);
  });

  it('reads inside a caller\'s shadowWrite() are never refused', async () => {
    const google = readOnlyGoogle();
    const { core } = build({ shadowMode: true }, { fetch: google.fetch });
    const r = await shadowWrite({
      shadowMode: false,
      logger: mockServices.logger.mock(),
      action: 'x.y',
      target: 't',
      actor: 'system:test',
      write: () => core.clients.serviceUsage.listEnabledServices('demo-a'),
    });
    expect(r.executed).toBe(true);
  });

  it('the pass-through does not leak: a direct call right after the caller\'s is wrapped again', async () => {
    const google = readOnlyGoogle();
    const { core, rows } = build({ shadowMode: true }, { fetch: google.fetch });
    await sibling(core, memoryAudit().audit, true);
    await core.clients.cloudIdentityGroups.addMember('team@example.com', 'bob@example.com');
    expect(google.calls).toEqual([]);
    expect(rows).toHaveLength(1);
  });

  it('concurrent calls do not share the pass-through (a direct call next to a caller\'s is still wrapped)', async () => {
    const google = readOnlyGoogle();
    const { core, rows } = build({ shadowMode: true }, { fetch: google.fetch });
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const slow = shadowWrite({
      shadowMode: false,
      logger: mockServices.logger.mock(),
      action: 'x.y',
      target: 't',
      actor: 'system:test',
      write: async () => {
        await gate;
      },
    });
    await core.clients.cloudIdentityGroups.addMember('team@example.com', 'bob@example.com');
    release();
    await slow;
    expect(google.calls).toEqual([]);
    expect(rows).toHaveLength(1);
  });
});

describe('class guard: every method of every client is classified', () => {
  const clients = {
    cloudIdentityGroups: createSimulatedCloudIdentityGroupsClient(),
    serviceUsage: createSimulatedServiceUsageClient(),
    cloudAsset: createSimulatedCloudAssetClient({ policies: [], resources: [] } as any),
    bigQuery: createSimulatedBigQueryReader(),
  };
  // Read-only by contract: listing, getting, searching; BigQueryReader.query is a parameterised read (it is capped by
  // maximumBytesBilled and the reader contract takes no DML).
  const reads: Record<string, string[]> = {
    cloudIdentityGroups: ['listMembers', 'listUserGroups', 'isMember', 'lookupMember'],
    serviceUsage: ['listEnabledServices', 'getServiceState'],
    cloudAsset: ['searchAllIamPolicies', 'searchAllResources'],
    bigQuery: ['query'],
  };

  it.each(Object.keys(clients))('%s: each method is a declared read or a wrapped write', name => {
    const methods = Object.entries(clients[name as keyof typeof clients])
      .filter(([, v]) => typeof v === 'function')
      .map(([k]) => k)
      .sort();
    const classified = [...(reads[name] ?? []), ...Object.keys(CLIENT_WRITE_METHODS[name as keyof typeof CLIENT_WRITE_METHODS] ?? {})].sort();
    expect(methods).toEqual(classified);
  });
});

describe('the membership look-up through the service', () => {
  it('is a read: it goes to Google in shadow mode, and an override without it stays without it', async () => {
    const google = readOnlyGoogle();
    const { core, rows } = build({ shadowMode: true }, { fetch: google.fetch });
    expect(await core.clients.cloudIdentityGroups.lookupMember!('team@example.com', 'alice@example.com')).toEqual({ status: 'member' });
    expect(google.calls).toHaveLength(3);
    expect(rows).toEqual([]);

    const { lookupMember: _without, ...older } = createSimulatedCloudIdentityGroupsClient();
    const overridden = build({}, { overrides: { clients: { cloudIdentityGroups: older } } });
    expect(overridden.core.clients.cloudIdentityGroups.lookupMember).toBeUndefined();
  });
});
