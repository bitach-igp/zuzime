// TST-INS-031 (T-2092): the worker ends the join requests that are out of time, whatever `phase1.joinPage` says, in bounded runs.
import { randomBytes } from 'node:crypto';
import { createApp } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { createPiiCipher } from '@zuz/api/crypto/pii';
import { JoinRequestStore, LINK_DAYS } from '@zuz/api/institutions/join/store';
import { createRegistry } from '@zuz/api/registry';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { createLogger, createMetrics, Secret, uuidv7, type LogFields } from '@zuz/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildJobs, loadCatalogueConfig, pgRunLog } from '../jobs.ts';
import { noLock, Scheduler, type Job } from '../scheduler.ts';
import { JOIN_EXPIRY_BATCH, JOIN_EXPIRY_MAX_BATCHES, JoinExpiryJob } from './join-expiry-job.ts';

const T0 = new Date('2026-12-28T09:00:00.000Z');
const LINK_END = new Date(T0.getTime() + LINK_DAYS * 86_400_000);
const NAME = 'Dana Example';
const PHONE = '+972500000001';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

let db: TestDatabase;
let store: JoinRequestStore;
let job: Job;
let now = LINK_END;
const institution = uuidv7(T0);

/** Adds an open request made at T0, with a confirmed phone. */
async function open(): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const { request } = await store.create(db, { institutionId: institution, memberName: NAME, createdBy: uuidv7(T0), idempotencyKey: `t2092-${uuidv7(T0)}`, token }, T0);
  expect(await store.confirmPhone(db, token, { phone: PHONE, session: randomBytes(32).toString('base64url') }, T0)).toBe(true);
  return request.id;
}
const row = async (id: string) =>
  (await db.query<{ status: string; phone: unknown; member_name: string }>('select r.status, r.phone, m.member_name from org.join_request r join org.member m on m.id = r.member_id where r.id = $1', [id])).rows[0]!;
const left = async () => (await db.query<{ n: number }>(`select count(*)::int as n from org.join_request where status = 'open'`)).rows[0]!.n;

/** The log and metric lines of one run under the scheduler, as the worker prints them. */
async function lines(run: Job['run']): Promise<{ log: string[]; metrics: string[] }> {
  const log: string[] = [];
  const metrics: string[] = [];
  const logger = createLogger({ service: 'worker', write: (l) => log.push(l) });
  const s = new Scheduler([{ ...job, run }], noLock, (event, fields) => logger(event, fields as LogFields), createMetrics({ write: (l) => metrics.push(l) }));
  s.start();
  await vi.waitFor(() => expect(log).toHaveLength(1), { timeout: 10_000 });
  await s.stop();
  return { log, metrics };
}

beforeAll(async () => {
  db = await createTestDatabase();
  store = new JoinRequestStore(db, pii);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Example Seminary', 'IL')`, [institution]);
  const { registry } = createRegistry('sim');
  const app = createApp({ db, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, pii, flags: new StaticFlags(undefined, { 'phase1.joinPage': false }) });
  job = buildJobs({ app, db, registry, market: 'IL', clock: () => now, runs: pgRunLog(db), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'join-expire-requests')!;
}, 60_000);
afterAll(() => db.close());
beforeEach(async () => {
  now = new Date(LINK_END.getTime() + 60 * 86_400_000);
  await job.run(); // nothing live is left from an earlier test
  now = LINK_END;
});

describe('the join request expiry job (T-2092)', () => {
  it('the job of the table ends what is out of time with `phase1.joinPage` off, and a repeat finds nothing', async () => {
    const id = await open();
    now = new Date(LINK_END.getTime() - 1);
    expect(await job.run()).toEqual({ ranAt: now.toISOString(), expired: 0 });
    expect(await row(id)).toMatchObject({ status: 'open', member_name: NAME });
    now = LINK_END;
    expect(await job.run()).toEqual({ ranAt: now.toISOString(), expired: 1 });
    expect(await row(id)).toEqual({ status: 'expired', phone: null, member_name: 'Not joined' });
    expect(await job.run()).toMatchObject({ expired: 0 });
  });

  it('a short batch ends the run', async () => {
    for (let i = 0; i < 5; i += 1) await open();
    const spy = vi.spyOn(store, 'expireDue');
    expect(await new JoinExpiryJob(store, () => now, 2, 10).run()).toMatchObject({ expired: 5 });
    expect(await Promise.all(spy.mock.results.map((r) => r.value as Promise<number>))).toEqual([2, 2, 1]);
    spy.mockRestore();
  });

  it('a backlog stops at the bound and the next run goes on', async () => {
    for (let i = 0; i < 7; i += 1) await open();
    const bounded = new JoinExpiryJob(store, () => now, 2, 2);
    expect(await bounded.run()).toMatchObject({ expired: 4 });
    expect(await left()).toBe(3);
    expect(await bounded.run()).toMatchObject({ expired: 3 });
    expect(await left()).toBe(0);
  });

  it('takes 500 at a time and at most 10 batches by default', async () => {
    const expireDue = vi.fn(async (_now: Date, limit: number) => limit);
    expect(await new JoinExpiryJob({ expireDue }, () => now).run()).toMatchObject({ expired: 5000 });
    expect(expireDue.mock.calls).toEqual(Array.from({ length: 10 }, () => [now, 500]));
    expect([JOIN_EXPIRY_BATCH, JOIN_EXPIRY_MAX_BATCHES]).toEqual([500, 10]);
  });

  it('a failure is rethrown: the scheduler reports the run as failed, and its line has no name or phone', async () => {
    const failing = new JoinExpiryJob({ expireDue: async () => { throw new TypeError(`${NAME} ${PHONE}`); } }, () => now);
    await expect(failing.run()).rejects.toThrow(TypeError);
    const { log, metrics } = await lines(() => failing.run());
    expect(JSON.parse(log[0]!)).toMatchObject({ event: 'job_failed', job: 'join-expire-requests', error: 'TypeError' });
    expect(metrics.map((l) => JSON.parse(l) as Record<string, unknown>)).toContainEqual(expect.objectContaining({ job: 'join-expire-requests', 'job.failure': 1 }));
    expect(log[0]).not.toMatch(/Dana|97250/);
  });

  it('the result has a time and a count only, and no name, phone or id is in the log line', async () => {
    const id = await open();
    const results: unknown[] = [];
    const { log } = await lines(async () => {
      const r = await job.run();
      results.push(r);
      return r;
    });
    expect(results).toEqual([{ ranAt: now.toISOString(), expired: 1 }]);
    expect(JSON.parse(log[0]!)).toMatchObject({ event: 'job_ran', job: 'join-expire-requests' });
    expect(log[0]).not.toMatch(/Dana|97250/);
    expect(log[0]).not.toContain(id);
  });
});
