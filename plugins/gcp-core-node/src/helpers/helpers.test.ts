import { mockServices } from '@backstage/backend-test-utils';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  advisoryLockKeys,
  collect,
  createInMemoryAuditLog,
  createInMemoryTelemetryRecorder,
  isAuditAfterWriteError,
  pageParams,
  paginateTokens,
  shadowWrite,
  toCsvStream,
  withAdvisoryLock,
} from './index';
import { assertTableName } from './tableName';

describe('shadowWrite', () => {
  const base = { logger: mockServices.logger.mock(), action: 'gca.license.assign', target: 'a@example.com', actor: 'admin@example.com' };

  it('skips and audits shadow_skip in shadow mode', async () => {
    const audit = createInMemoryAuditLog();
    const write = jest.fn();
    expect(await shadowWrite({ ...base, shadowMode: true, audit, write })).toEqual({ executed: false, outcome: 'shadow_skip' });
    expect(write).not.toHaveBeenCalled();
    expect(audit.entries[0]).toMatchObject({ action: 'gca.license.assign', dryRun: true, details: { outcome: 'shadow_skip' } });
  });

  it('executes and audits outside shadow mode', async () => {
    const audit = createInMemoryAuditLog();
    expect(await shadowWrite({ ...base, shadowMode: false, audit, write: async () => 42 })).toEqual({ executed: true, result: 42 });
    expect(audit.entries[0]).toMatchObject({ dryRun: false, details: { outcome: 'executed' } });
  });

  it('audits a failed write and rethrows', async () => {
    const audit = createInMemoryAuditLog();
    await expect(
      shadowWrite({ ...base, shadowMode: false, audit, write: async () => { throw new Error('denied'); } }),
    ).rejects.toThrow('denied');
    expect(audit.entries[0].details).toEqual({ outcome: 'failed', error: 'INTERNAL', errorMessage: 'Internal error' });
  });

  it('audits the outcome read from the result by outcomeOf; an unreadable result stays executed', async () => {
    const audit = createInMemoryAuditLog();
    const outcomeOf = (r: { status: string }) => ({ outcome: r.status === 'ok' ? 'executed' : r.status, code: 'X' });
    await shadowWrite({ ...base, shadowMode: false, audit, write: async () => ({ status: 'failed' }), outcomeOf });
    await shadowWrite({ ...base, shadowMode: false, audit, write: async () => ({ status: 'ok' }), outcomeOf: () => { throw new Error('x'); } });
    expect(audit.entries.map(e => e.details)).toEqual([
      { outcome: 'failed', code: 'X' },
      { outcome: 'executed', outcomeUnread: true },
    ]);
  });
});

describe('shadowWrite boundaries', () => {
  const base = { logger: mockServices.logger.mock(), action: 'a', target: 't', actor: 'u@example.com' };

  it('an audit failure after a successful write is its own error, never a failed write', async () => {
    const rows: any[] = [];
    let calls = 0;
    const audit = { append: async (e: any) => (++calls === 1 ? Promise.reject(new Error('pool timeout')) : void rows.push(e)) } as any;
    const write = jest.fn(async () => 'done');
    const err = await shadowWrite({ ...base, shadowMode: false, audit, write }).catch(e => e);
    expect(write).toHaveBeenCalledTimes(1);
    expect(isAuditAfterWriteError(err)).toBe(true);
    expect(err).toMatchObject({ executed: true, result: 'done' });
    expect(rows.filter(r => r.details?.outcome === 'failed')).toEqual([]);
  });

  it('writes only when shadowMode is exactly false; a non-boolean is refused', async () => {
    const write = jest.fn();
    for (const shadowMode of [undefined, null, 'false', 0, 1] as any[]) {
      await expect(shadowWrite({ ...base, shadowMode, write })).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    }
    expect(write).not.toHaveBeenCalled();
  });
});

describe('in-memory audit log', () => {
  it('lists newest first with filters, total and pagination', async () => {
    let t = 0;
    const audit = createInMemoryAuditLog({ now: () => new Date(++t * 1000) });
    for (const actor of ['a', 'b', 'a']) await audit.append({ actor, action: 'x', target: 't', dryRun: false });
    const { items, total } = await audit.list({ actor: 'a', limit: 1 });
    expect(total).toBe(2);
    expect(items[0].id).toBe(3);
    expect((await collect(audit.iterate())).map(e => e.id)).toEqual([3, 2, 1]);
  });
});

describe('telemetry recorder', () => {
  it('tracks ok and error outcomes and purges old events', async () => {
    let t = 0;
    const rec = createInMemoryTelemetryRecorder({ now: () => new Date(t) });
    await rec.track({ target: 'x', operation: 'y', origin: 'JOB' }, async () => {
      t += 5;
    });
    await expect(rec.track({ target: 'x', operation: 'y', origin: 'UX' }, async () => { throw new Error('e'); })).rejects.toThrow('e');
    expect(rec.events.map(e => [e.durationMs, e.outcome])).toEqual([[5, 'ok'], [0, 'error']]);
    t = 11 * 86_400_000;
    expect(await rec.purge()).toBe(2);
  });
});

describe('toCsvStream', () => {
  it('streams a sanitized CSV from an async iterable', async () => {
    async function* rows() {
      yield { a: '=cmd', b: 1 };
      yield { a: 'ok', b: 2 };
    }
    const chunks: string[] = [];
    for await (const c of toCsvStream(rows(), [{ key: 'a', header: 'A' }, { key: 'b', header: 'B' }], { delimiter: ';' })) chunks.push(String(c));
    expect(chunks.join('')).toBe("A;B\r\n'=cmd;1\r\nok;2\r\n");
  });
});

describe('pagination helpers', () => {
  it('follows page tokens', async () => {
    const pages: Record<string, { items: number[]; nextPageToken?: string }> = {
      '': { items: [1, 2], nextPageToken: 't2' },
      t2: { items: [3] },
    };
    expect(await collect(paginateTokens(async t => pages[t ?? '']))).toEqual([1, 2, 3]);
    await expect(collect(paginateTokens(async () => ({ items: [], nextPageToken: 'again' }), 3))).rejects.toThrow(/3 pages/);
  });

  it('clamps page parameters', () => {
    expect(pageParams({})).toEqual({ limit: 50, offset: 0 });
    expect(pageParams({ limit: '5000', offset: '-3' })).toEqual({ limit: 1000, offset: 0 });
  });
});

describe('withAdvisoryLock when the unlock fails', () => {
  function fakeKnex(unlock: () => Promise<unknown>) {
    const conn: any = {
      query: jest.fn(async (sql: string) => (sql.includes('pg_try_advisory_lock') ? { rows: [{ locked: true }] } : unlock())),
      on: jest.fn(),
      removeListener: jest.fn(),
    };
    const order: string[] = [];
    const client = {
      config: { client: 'pg' },
      acquireConnection: async () => conn,
      destroyRawConnection: jest.fn(async () => void order.push('destroy')),
      releaseConnection: jest.fn(async () => void order.push('release')),
    };
    return { knex: { client } as any, conn, client, order };
  }

  it('never hands the still-locked connection back to the pool alive', async () => {
    const { knex, conn, client, order } = fakeKnex(async () => Promise.reject(new Error('statement timeout')));
    await withAdvisoryLock(knex, 'p:job', async () => 'done').catch(() => undefined);
    expect(client.destroyRawConnection).toHaveBeenCalledWith(conn);
    expect(conn.__knex__disposed).toBeTruthy();
    expect(order).toEqual(['destroy', 'release']);
  });

  it('a clean unlock keeps the connection', async () => {
    const { knex, client } = fakeKnex(async () => ({ rows: [{ pg_advisory_unlock: true }] }));
    expect(await withAdvisoryLock(knex, 'p:job', async () => 'done')).toEqual({ acquired: true, result: 'done' });
    expect(client.destroyRawConnection).not.toHaveBeenCalled();
    expect(client.releaseConnection).toHaveBeenCalledTimes(1);
  });
});

describe('guards', () => {
  it('advisory lock keys are stable', () => {
    expect(advisoryLockKeys('job')).toEqual(advisoryLockKeys('job'));
    expect(advisoryLockKeys('job')).not.toEqual(advisoryLockKeys('other'));
  });
  it('table names must be lowercase with the expected suffix', () => {
    expect(() => assertTableName('gca_audit_log', '_audit_log')).not.toThrow();
    expect(() => assertTableName('gca_audit_log; drop', '_audit_log')).toThrow();
    expect(() => assertTableName('gca_log', '_audit_log')).toThrow();
  });
});

describe('shadowWrite failure audit is sanitised', () => {
  it('never copies a credentialed URL or a token from the error into the audit or the log', async () => {
    const audit = createInMemoryAuditLog();
    const logs: unknown[] = [];
    const logger = { info: () => {}, warn: (...a: unknown[]) => logs.push(a), error: () => {}, debug: () => {}, child: () => logger } as any;
    const leak = `POST https://bot:hunter2@git.example.com/x?private_token=abc failed: Bearer ${['ya29', 'secret'].join('.')}`; // made up
    for (const err of [new Error(leak), new GcpCoreError('UPSTREAM_ERROR', leak)]) {
      await expect(
        shadowWrite({ shadowMode: false, logger, action: 'a', target: 't', actor: 'u@example.com', audit, write: async () => Promise.reject(err) }),
      ).rejects.toBe(err);
    }
    const rows = (await audit.list({})).items;
    const text = JSON.stringify([rows, logs]);
    for (const secret of ['hunter2', 'abc', 'ya29']) expect(text).not.toContain(secret);
    expect(rows.map((r: any) => [r.details.error, r.details.errorMessage]).sort()).toEqual([
      ['INTERNAL', 'Internal error'],
      ['UPSTREAM_ERROR', 'POST https://git.example.com/x failed: Bearer <redacted>'],
    ]);
  });
});
