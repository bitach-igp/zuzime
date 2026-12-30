// T-0022: the job table runs every periodic job, and the next job cannot be forgotten. The coverage test
// reads apps/worker/src: a module exporting a class with a run/sweep/poll/sync… method, or a `run` function, must
// be imported by jobs.ts or named in JOB_EXCLUSIONS with a reason, and every exclusion must still be real.
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { ProjectionCardSweepRun } from './ledger/projection-card-sweep.ts';
import { createApp } from '@zuz/api/app';
import { PostgresIdentityRepository } from '@zuz/api/auth/pg-repository';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { loadRegistry, StaticFlags, type FeatureFlags } from '@zuz/api/billing/capabilities';
import { decideKyb } from '@zuz/api/test-institution';
import { createLogger, createMetrics, Secret, uuidv7, type LogFields } from '@zuz/domain';
import { createPiiCipher } from '@zuz/api/crypto/pii';
import { linkRef } from '@zuz/api/ops/external-ref';
import type { Transfer } from '@zuz/api/transfers/service';
import { SocialTokenRevoker } from '@zuz/api/auth/social';
import { PERDIEM_ACCOUNT_REF } from '@zuz/api/wallet/member-accounts';
import { NoticeGate, type GateNotice } from '@zuz/api/notify/gate';
import { MemberMails } from '@zuz/api/notify/member-mails';
import { PostgresPreferenceStore } from '@zuz/api/notify/preferences';
import { createRegistry } from '@zuz/api/registry';
import { runLoad } from '@zuz/api/wallet/loads';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildJobs, CATALOGUE_CONFIG, catalogueConfigSchema, crowdedFundingMarkets, JOB_EXCLUSIONS, loadCatalogueConfig, NIGHTLY, cardSweepRecorded, pgCycleLog, pgRunLog } from './jobs.ts';
import { ClosureMendJob } from './wallet/closure-mend-job.ts';
import { AllowancePendingJob } from './institutions/allowance-pending-job.ts';
import { LoadNoticesStep } from './wallet/load-notices.ts';
import { PerDiemNoticesJob } from './wallet/per-diem-notices-job.ts';
import { LoadWorkflow } from './wallet/load-workflow.ts';
import { cycle, CYCLE_BUCKET_MS, DAILY_TICK_MS, IDLE, noLock, Scheduler, type Job } from './scheduler.ts';
import { BillingError, BillingSimulator, EsimSimulator, fixedClock, FundingError, InstitutionBankingSimulator, MemberAccountSimulator, type AdvanceableClock, type BillingPort, type InstitutionBankingPort, type Market, type Notification, type NotifyPort } from '@zuz/ports';
import { money } from '@zuz/domain';

const SRC = new URL('./', import.meta.url);
const read = (rel: string): string => readFileSync(new URL(rel, SRC), 'utf8');

/** Exports a class with a run/sweep/poll/sync… method, or a `run` function: something a scheduler would call. */
const isJobLike = (code: string): boolean =>
  (/^export class /m.test(code) && /^ {2}(?:async )?(?:run|sweep|poll|sync\w*)\(/m.test(code)) || /^export (?:async )?function run\(/m.test(code);

const modules = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => f.split('\\').join('/'));

/** One run of a job under the scheduler, as the worker's logger prints it. */
async function printedLine(job: Job): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  const logger = createLogger({ service: 'worker', write: (l) => lines.push(l) });
  const scheduler = new Scheduler([job], noLock, (event, fields) => logger(event, fields as LogFields));
  scheduler.start();
  await vi.waitFor(() => expect(lines).toHaveLength(1), { timeout: 10_000 });
  await scheduler.stop();
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

describe('the job table covers every job (T-0022)', () => {
  const table = read('jobs.ts');
  const imported = new Set([...table.matchAll(/from '\.\/([^']+)'/g)].map((m) => m[1]!));

  it('finds the job-like modules it is meant to police', () => {
    // A detector that matched nothing would pass everything below; these are known jobs.
    for (const m of ['wallet/load-workflow.ts', 'esim/usage.ts', 'recon/recon.ts', 'cards/issue-workflow.ts', 'catalogue/sync.ts']) expect(isJobLike(read(m)), m).toBe(true);
    expect(isJobLike(read('monitoring/rules.ts'))).toBe(false);
  });

  it('registers or excuses, with a reason, every job-like module in apps/worker/src', () => {
    const orphans = modules.filter((m) => isJobLike(read(m)) && !imported.has(m) && !(m in JOB_EXCLUSIONS));
    expect(orphans, 'add these to buildJobs, or to JOB_EXCLUSIONS with the reason they are not periodic').toEqual([]);
  });

  it('excuses only modules that exist, are job-like and are not also in the table', () => {
    for (const [m, reason] of Object.entries(JOB_EXCLUSIONS)) {
      expect(modules, m).toContain(m);
      expect(isJobLike(read(m)), `${m} is no longer job-like: drop its exclusion`).toBe(true);
      expect(imported.has(m), `${m} is both scheduled and excluded`).toBe(false);
      expect(reason.length, m).toBeGreaterThan(10);
    }
  });
});

describe('buildJobs (T-0022)', () => {
  const NOW = new Date('2026-10-19T09:00:00Z');
  let db: TestDatabase;
  let jobs: Job[];
  const results = new Map<string, unknown>();

  beforeAll(async () => {
    db = await createTestDatabase();
    const { registry } = createRegistry('sim');
    const app = createApp({ db, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW });
    jobs = buildJobs({ app, db, registry, market: 'IL', clock: () => NOW, runs: pgRunLog(db), catalogue: loadCatalogueConfig() });
  }, 60_000);
  afterAll(async () => db.close());

  it('schedules each job on the cycle its module declares', () => {
    expect(Object.fromEntries(jobs.map((j) => [j.name, j.everyMs / 1000]))).toEqual({
      'card-token-events': 30,
      'billing-events': 30,
      'load-sweep': 60,
      'send-sweep': 60,
      'payout-sweep': 60,
      'p2p-release-holds': 60,
      'fx-void-stale': 60,
      'metrics-market': 60,
      'metrics-recon': 60,
      'webhook-replay': 60,
      'outbox-publish': 10,
      'auth-event-deliver': 30,
      'fx-refresh-rates': 300,
      'ach-release-holds': 300,
      'us-funding-sweep': 300,
      'p2p-expire-requests': 900,
      'p2p-expire-invites': 900,
      'join-expire-requests': 900,
      'auto-reload': 900,
      'agent-expire-intents': 900,
      'agent-notify-intents': 60,
      'notice-release': 60,
      monitoring: 3600,
      'per-diem-notices': 300,
      'allowance-pending': 300,
      'per-diem-moves': 300,
      'per-diem-card-link': 300,
      'projection-backfill': 600,
      'projection-card-sweep': 21_600,
      'esim-usage': 3600,
      'addon-fulfil': 10,
      'directory-drift': 600,
      'sso-marker-purge': 900,
      'founding-alert': 60,
      'closure-mend': 900,
      'card-release-holds': 3600,
      ...Object.fromEntries(Object.keys(NIGHTLY).map((n) => [n, DAILY_TICK_MS / 1000])),
    });
    // The nightly jobs tick every minute and run once a day at their Israel time.
    expect(NIGHTLY).toEqual({ 'balance-proof': '02:30', 'catalogue-sync': '03:00', 'kyb-rescreen': '05:00', 'kyb-refresh': '05:15', 'partner-recon': '05:30', 'deposit-reconcile': '06:30', 'us-banking-recon': '03:00', 'directory-report': '04:00', 'hosted-load-recon': '04:30', 'refund-recon': '04:45', 'projection-recon': '03:30' });
  });

  it('gives every job a scope: market jobs sweep their own market\'s rows, club jobs run one at a time in the club (T-0028)', () => {
    const byScope = (scope: string) => jobs.filter((j) => j.scope === scope).map((j) => j.name).sort();
    expect(byScope('market')).toEqual(['ach-release-holds', 'addon-fulfil', 'allowance-pending', 'auto-reload', 'billing-events', 'card-token-events', 'catalogue-sync', 'deposit-reconcile', 'directory-drift', 'directory-report', 'esim-usage', 'hosted-load-recon', 'kyb-rescreen', 'load-sweep', 'metrics-market', 'p2p-release-holds', 'partner-recon', 'payout-sweep', 'per-diem-card-link', 'per-diem-moves', 'per-diem-notices', 'projection-backfill', 'projection-recon', 'refund-recon', 'us-banking-recon', 'us-funding-sweep', 'webhook-replay']);
    expect(byScope('club')).toEqual(['agent-expire-intents', 'agent-notify-intents', 'auth-event-deliver', 'balance-proof', 'card-release-holds', 'closure-mend', 'founding-alert', 'fx-refresh-rates', 'fx-void-stale', 'join-expire-requests', 'kyb-refresh', 'metrics-recon', 'monitoring', 'notice-release', 'outbox-publish', 'p2p-expire-invites', 'p2p-expire-requests', 'projection-card-sweep', 'send-sweep', 'sso-marker-purge']);
    expect(jobs.every((j) => j.scope === 'market' || j.scope === 'club')).toBe(true);
  });

  it('runs one cycle of every job against a fresh schema without an error', async () => {
    const failed: string[] = [];
    for (const j of jobs) {
      await j
        .run()
        .then((v) => results.set(j.name, v))
        .catch((e: unknown) => failed.push(`${j.name}: ${e instanceof Error ? e.message : String(e)}`));
    }
    expect(failed).toEqual([]);
  });

  it('records each nightly run in ops.job_run for its Israel day, so a second tick that day does nothing', async () => {
    const r = await db.query<{ job: string; run_date: string }>(`select job, to_char(run_date, 'YYYY-MM-DD') as run_date from ops.job_run order by job`);
    // The balance proof and the KYB refresh are the club's; the catalogue sync, the KYB rescreen and the deposit
    // reconciliation ask this market's providers, so their runs are keyed by market.
    expect(r.rows).toEqual([
      { job: 'IL:catalogue-sync', run_date: '2026-10-19' },
      { job: 'IL:deposit-reconcile', run_date: '2026-10-19' },
      { job: 'IL:directory-report', run_date: '2026-10-19' },
      { job: 'IL:hosted-load-recon', run_date: '2026-10-19' },
      { job: 'IL:kyb-rescreen', run_date: '2026-10-19' },
      { job: 'IL:partner-recon', run_date: '2026-10-19' },
      { job: 'IL:projection-recon', run_date: '2026-10-19' },
      { job: 'IL:refund-recon', run_date: '2026-10-19' },
      { job: 'IL:us-banking-recon', run_date: '2026-10-19' },
      { job: 'balance-proof', run_date: '2026-10-19' },
      { job: 'kyb-refresh', run_date: '2026-10-19' },
    ]);
    const proof = jobs.find((j) => j.name === 'balance-proof')!;
    expect(typeof (await proof.run())).toBe('symbol'); // IDLE: already ran today
    expect((await db.query(`select 1 from ops.case where kind = 'balance_break'`)).rowCount).toBe(0);
  });

  it('closure-mend also sweeps the sign-in tokens that wait for their revoke, with the flag off; the report has counts only (T-2169, TST-AUTH-005)', () => {
    expect(results.get('closure-mend')).toMatchObject({ errors: 0, social: { flows: 0, retried: 0, revoked: 0, cases: 0, waiting: 0, errors: 0 } });
  });

  it('the two parts of closure-mend each run when the other fails, and the errors of both are on its line (T-2169, TST-AUTH-005)', async () => {
    const job = jobs.find((j) => j.name === 'closure-mend')!;
    const mend = vi.spyOn(ClosureMendJob.prototype, 'run');
    const sweep = vi.spyOn(SocialTokenRevoker.prototype, 'sweep');
    try {
      mend.mockRejectedValueOnce(new Error('mend failed'));
      await expect(job.run()).rejects.toThrow('mend failed');
      expect(sweep).toHaveBeenCalledTimes(1);
      sweep.mockRejectedValueOnce(new Error('sweep failed'));
      await expect(job.run()).rejects.toThrow('sweep failed');
      expect(mend).toHaveBeenCalledTimes(2);
      sweep.mockResolvedValueOnce({ flows: 0, retried: 2, revoked: 0, cases: 0, waiting: 0, errors: 2 });
      expect(await printedLine(job)).toMatchObject({ job: 'closure-mend', errors: 2 });
    } finally {
      mend.mockRestore();
      sweep.mockRestore();
    }
  });

  it('the load sweep answers its own report with the notice counts beside it, and the load notices have no job of their own (T-1783)', () => {
    expect(results.get('load-sweep')).toMatchObject({ attempted: 0, errors: [], notices: { scanned: 0, sent: 0 } });
    expect(jobs.filter((j) => j.name.includes('notice')).map((j) => j.name)).toEqual(['notice-release', 'per-diem-notices']);
  });

  it('the load sweep answers the counts of the followed refunds beside its report (T-2014)', () => {
    expect(results.get('load-sweep')).toMatchObject({ refunds: { read: 0 }, followed: { taken: 0, settled: 0, failed: 0, cancelled: 0, open: 0, cases: 0, outage: false, errors: [] } });
    expect(results.get('load-sweep')).not.toHaveProperty('followErrors');
  });

  it('the load sweep gives the counts of its notices at the top, so its line has them (T-2153, TST-NOT-001)', async () => {
    const sweep = jobs.find((j) => j.name === 'load-sweep')!;
    const notices = vi.spyOn(LoadNoticesStep.prototype, 'run');
    try {
      notices.mockResolvedValueOnce({ scanned: 3, sent: 2, deferred: 0, suppressed: 0, failed: 1 });
      expect(await printedLine(sweep)).toMatchObject({ job: 'load-sweep', noticesSent: 2, noticesFailed: 1, failed: 0 });
      // A notice step that answered no counts gives none.
      notices.mockResolvedValueOnce({ error: true });
      const report = await sweep.run();
      expect(report).not.toHaveProperty('noticesSent');
      expect(report).not.toHaveProperty('noticesFailed');
    } finally {
      notices.mockRestore();
    }
  });

  it('the outbox drain answers its own counts beside the webhook deliveries, none of them on the simulator (T-1826)', () => {
    expect(results.get('outbox-publish')).toEqual({ published: 0, failed: 0, delivered: 0, retried: 0, exhausted: 0, unrecorded: 0, deferred: 0 });
  });

  it('asks the market\'s vendors for what config/catalogue.json lists', () => {
    // A fresh schema has no price rules, so the sync sees every package and prices none (REQ-MKT-002).
    expect(results.get('catalogue-sync')).toMatchObject({
      esim: { provider: 'simulator', kind: 'esim', seen: 4, priced: 0 },
      insurance: { provider: 'simulator', kind: 'insurance', seen: 2, priced: 0 },
    });
  });

  it('refuses a catalogue config that is missing, malformed or carries unknown keys', () => {
    expect(() => loadCatalogueConfig(new URL('./no-such.json', CATALOGUE_CONFIG))).toThrow(/ENOENT/);
    const good = loadCatalogueConfig();
    expect(catalogueConfigSchema.safeParse({ ...good, extra: 1 }).success).toBe(false);
    expect(catalogueConfigSchema.safeParse({ ...good, esim: { countries: ['israel'] } }).success).toBe(false);
    expect(catalogueConfigSchema.safeParse({ ...good, insurance: { products: [] } }).success).toBe(false);
  });
});

// T-0684 (REQ-LED-004): the partner reconciliation rides the nightly loop at 05:30 Israel time, reads yesterday's statement from the
// funding vendor (here the simulator) and opens one case per break before the 06:00 deadline.
describe('partner-recon (T-0684)', () => {
  let rdb: TestDatabase;
  let job: Job;
  let sim: ReturnType<typeof createRegistry>['simulators']['simulators']['funding'];
  let now = new Date('2026-11-10T03:29:00Z'); // 05:29 in Israel
  const runCases = async () => (await rdb.query<{ dedupe_key: string; payload: Record<string, string> }>(`select dedupe_key, payload from ops.case where kind = 'recon_break' order by dedupe_key`)).rows;
  const charge = (minor: bigint, key: string) => sim.createLoad({ customerId: 'c', method: 'card', amount: money(minor, 'USD'), paymentMethodId: 'pm_ok' }, key);

  beforeAll(async () => {
    rdb = await createTestDatabase();
    const simClock = fixedClock('2026-11-09T10:00:00Z') as AdvanceableClock; // the 9th: the day the 10th's run reconciles
    const { registry, simulators } = createRegistry('sim', simClock);
    sim = simulators.simulators.funding;
    const app = createApp({ db: rdb, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now });
    job = buildJobs({ app, db: rdb, registry, market: 'IL', clock: () => now, runs: pgRunLog(rdb), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'partner-recon')!;
  }, 60_000);
  afterAll(async () => rdb.close());

  it('waits for 05:30 Israel time, then runs once for the day and opens one case per break', async () => {
    const ghost = await charge(1_234n, 'partner-recon-ghost-1'); // the vendor settled it; we never journaled it
    expect(await job.run()).toBe(IDLE); // 05:29
    now = new Date('2026-11-10T03:30:00Z'); // 05:30
    expect(await job.run()).toMatchObject({ runDate: '2026-11-10', statementDate: '2026-11-09', matched: 0, breaks: 1, withinDeadline: true });
    expect(await runCases()).toEqual([{ dedupe_key: `recon:simulator:${ghost.loadId}:2026-11-10`, payload: expect.objectContaining({ reason: 'missing_journal', externalId: ghost.loadId, partnerMinor: '1234' }) }]);
    now = new Date('2026-11-10T03:45:00Z');
    expect(await job.run()).toBe(IDLE); // a second tick the same day does nothing
    expect(await runCases()).toHaveLength(1);
    expect((await rdb.query(`select 1 from ops.job_run where job = 'IL:partner-recon' and run_date = '2026-11-10'`)).rowCount).toBe(1);
  });

  it('a run that ends after 06:00 reports withinDeadline false and raises the RUN-03 alert', async () => {
    now = new Date('2026-11-11T04:30:00Z'); // 06:30 in Israel: the worker booted late
    expect(await job.run()).toMatchObject({ runDate: '2026-11-11', withinDeadline: false });
    const alert = (await runCases()).filter((c) => c.payload['reason'] === 'deadline_missed');
    expect(alert).toEqual([{ dedupe_key: 'recon:deadline:simulator:2026-11-11', payload: expect.objectContaining({ provider: 'simulator', runDate: '2026-11-11' }) }]);
  });

  it('a statement outage is logged as job_failed, opens no case, records no run, and the next tick retries', async () => {
    const before = (await runCases()).length;
    now = new Date('2026-11-12T03:30:00Z');
    sim.outageAfterPages = 0;
    const logs: { event: string; fields: Record<string, string | number | boolean> }[] = [];
    const scheduler = new Scheduler([job], noLock, (event, fields) => logs.push({ event, fields }));
    scheduler.start();
    await new Promise((r) => setTimeout(r, 200));
    await scheduler.stop();
    expect(logs).toEqual([{ event: 'job_failed', fields: expect.objectContaining({ job: 'partner-recon', error: 'FundingError', code: 'PROVIDER_UNAVAILABLE' }) }]);
    expect(await runCases()).toHaveLength(before);
    expect((await rdb.query(`select 1 from ops.job_run where job = 'IL:partner-recon' and run_date = '2026-11-12'`)).rowCount).toBe(0);
    sim.outageAfterPages = undefined;
    now = new Date('2026-11-12T03:31:00Z');
    expect(await job.run()).toMatchObject({ runDate: '2026-11-12', breaks: 0 });
    expect((await rdb.query(`select 1 from ops.job_run where job = 'IL:partner-recon' and run_date = '2026-11-12'`)).rowCount).toBe(1);
  });
});

// T-2014 (TST-WAL-005): `load-sweep` runs the loads, then the refunds of loads that stopped part way, then the notices, on the app's own services.
describe('load-sweep follows the refunds of loads (T-2014)', () => {
  it('a closure refund that stopped after its create is ended and the account closed, after the loads and before the notices', async () => {
    const sdb = await createTestDatabase();
    try {
      let now = new Date('2026-11-10T09:00:00Z');
      const { registry, simulators } = createRegistry('sim', fixedClock(now.toISOString()) as AdvanceableClock);
      const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
      const app = createApp({ db: sdb, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, pii, identity: new PostgresIdentityRepository(sdb, pii) });
      const { loads, closure, transfers, identity } = app.services;
      const party = uuidv7(now);
      await identity.createUser({ partyId: party, phone: '+972501250114', status: 'active', roles: [], createdAt: now.toISOString() });
      const { transfer } = await runLoad(loads, { payerPartyId: party, memberPartyId: party, method: 'card', amount: money(3_000n, 'USD'), paymentMethodId: 'pm_ok' }, 't2014-worker-load', now);
      const refund = await transfers.create({ idempotencyKey: `closure:${party}:${transfer.id}`, kind: 'refund', fromPartyId: party, amount: money(3_000n, 'USD') }, now);

      const order: string[] = [];
      const seen = <T extends object>(on: T, method: keyof T & string, name: string): void => {
        const real = on[method] as (...a: unknown[]) => Promise<unknown>;
        vi.spyOn(on as Record<string, (...a: unknown[]) => Promise<unknown>>, method).mockImplementation(async function (this: unknown, ...a) {
          order.push(name);
          return real.apply(this, a);
        });
      };
      seen(LoadWorkflow.prototype, 'sweep', 'loads');
      seen(closure, 'follow', 'refunds');
      seen(LoadNoticesStep.prototype, 'run', 'notices');
      const sweep = buildJobs({ app, db: sdb, registry, market: 'IL', clock: () => now, runs: pgRunLog(sdb), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'load-sweep')!;
      now = new Date(now.getTime() + 10 * 60_000);
      // The provider answers nobody: the errors are counted on the job's log line, and only their number is there.
      const down = vi.spyOn(simulators.simulators.funding, 'refund').mockRejectedValue(new FundingError('PROVIDER_UNAVAILABLE', 'never logged'));
      const lines: Record<string, unknown>[] = [];
      const scheduler = new Scheduler([sweep], noLock, (event, fields) => void lines.push({ event, ...fields }));
      scheduler.start();
      await vi.waitFor(() => expect(lines).toHaveLength(1), { timeout: 10_000 });
      await scheduler.stop();
      expect(lines).toEqual([{ event: 'job_ran', job: 'load-sweep', ms: expect.any(Number) as number, vendorReads: 0, failed: 0, followErrors: 1, noticesSent: 0, noticesFailed: 0 }]);
      down.mockRestore();
      order.length = 0;

      now = new Date(now.getTime() + 10 * 60_000);
      expect(await sweep.run()).toMatchObject({ attempted: 0, followed: { taken: 1, settled: 1, errors: [] }, notices: {} });
      expect(order).toEqual(['loads', 'refunds', 'notices']);
      expect((await transfers.get(refund.id))!.state).toBe('settled');
      expect(simulators.simulators.funding.refundCount((await loads.vendorLoadOf(transfer.id))!)).toBe(1);
      expect((await identity.findUser(party))!.status).toBe('closed');
    } finally {
      vi.restoreAllMocks();
      await sdb.close();
    }
  }, 60_000);
});

// ---- T-1465 (TST-LED-004): the card-authorization sweep runs once per 6-hour bucket across the club ----------------------
// Two workers (two markets) share ops.job_cycle. The sweep's answer is T-1464's ProjectionCardSweepAnswer; a bucket is recorded only when at
// least one card was read without error: accounts - unavailable - errors > 0.
describe('projection-card-sweep once per bucket (T-1465)', () => {
  let cdb: TestDatabase;
  beforeAll(async () => {
    cdb = await createTestDatabase();
  }, 60_000);
  afterAll(async () => cdb.close());

  const answer = (o: Partial<Extract<ProjectionCardSweepRun, { accounts: number }>>): ProjectionCardSweepRun => ({ accounts: 0, posted: 0, unavailable: 0, rejected: 0, errors: 0, errorClasses: [], skippedNoBinding: 0, ...o });
  const rows = async () => (await cdb.query<{ job: string; b: Date }>('select job, bucket_start as b from ops.job_cycle order by bucket_start')).rows.map((r) => `${r.job}@${new Date(r.b).toISOString()}`);

  /** Two workers over the shared table: each its own clock and its own answer. `a` runs first. */
  async function pair(first: ProjectionCardSweepRun | (() => never), second: ProjectionCardSweepRun, clocks: [string, string] = ['2026-12-13T06:10:00Z', '2026-12-13T09:10:00Z']) {
    await cdb.query('delete from ops.job_cycle'); // test cleanup as the owner role; the app role cannot (see the handoff)
    const ran: string[] = [];
    const make = (name: string, iso: string, a: ProjectionCardSweepRun | (() => never)): Job =>
      cycle(
        {
          name: 'projection-card-sweep',
          scope: 'club',
          everyMs: CYCLE_BUCKET_MS,
          run: async () => {
            ran.push(name);
            return typeof a === 'function' ? a() : a;
          },
          recorded: cardSweepRecorded,
        },
        pgCycleLog(cdb),
        () => new Date(iso),
      );
    const w1 = make('IL', clocks[0], first);
    const w2 = make('US', clocks[1], second);
    await w1.run().catch(() => undefined);
    const second2 = await w2.run();
    return { ran, second: second2 };
  }

  it('R1: two workers in different markets, clocks 3 hours apart in one bucket: only the first runs', async () => {
    const { ran, second } = await pair(answer({ accounts: 3, posted: 2 }), answer({ accounts: 3 }));
    expect(ran).toEqual(['IL']);
    expect(second).toBe(IDLE);
    expect(await rows()).toEqual(['projection-card-sweep@2026-12-13T06:00:00.000Z']);
  });

  it('R2: a run that returns { skipped: flag_off } records nothing, so the second worker runs', async () => {
    const { ran } = await pair({ skipped: 'flag_off' }, answer({ accounts: 1 }));
    expect(ran).toEqual(['IL', 'US']);
    expect(await rows()).toEqual(['projection-card-sweep@2026-12-13T06:00:00.000Z']); // the second one's
  });

  it('a run that was skipped because another run holds it ({ skipped: running }) records nothing either', async () => {
    const { ran } = await pair({ skipped: 'running' }, answer({ accounts: 1 }));
    expect(ran).toEqual(['IL', 'US']);
  });

  it('R3: a zero result (no member-card binding, or no accounts) records nothing, so the second worker runs', async () => {
    const { ran } = await pair(answer({}), answer({ accounts: 2 }));
    expect(ran).toEqual(['IL', 'US']);
    expect((await rows()).length).toBe(1);
  });

  it('R4: a run where every card is unavailable (an outage) records nothing', async () => {
    const { ran } = await pair(answer({ accounts: 4, unavailable: 4 }), answer({ accounts: 4 }));
    expect(ran).toEqual(['IL', 'US']);
  });

  it('R4c: a run where every account errors (errors == accounts, unavailable == 0) records nothing', async () => {
    const { ran } = await pair(answer({ accounts: 3, errors: 3, errorClasses: ['TypeError'] }), answer({ accounts: 3 }));
    expect(ran).toEqual(['IL', 'US']);
  });

  it('R4: a mix with no card read (some unavailable, the rest errors) records nothing', async () => {
    const { ran } = await pair(answer({ accounts: 3, unavailable: 1, errors: 2 }), answer({ accounts: 3 }));
    expect(ran).toEqual(['IL', 'US']);
  });

  it('R4b: some cards read and one unavailable records the bucket, and the second worker skips (one bad card must not make every worker re-read the club)', async () => {
    const { ran, second } = await pair(answer({ accounts: 5, posted: 1, unavailable: 1 }), answer({ accounts: 5 }));
    expect(ran).toEqual(['IL']);
    expect(second).toBe(IDLE);
    expect(await rows()).toEqual(['projection-card-sweep@2026-12-13T06:00:00.000Z']);
  });

  it('R4b: some cards read and one errors still records (a persistently bad row is T-1464\'s case, not a reason to retry the club)', async () => {
    const { ran } = await pair(answer({ accounts: 5, errors: 1, errorClasses: ['TypeError'] }), answer({ accounts: 5 }));
    expect(ran).toEqual(['IL']);
  });

  it('R5: a run that throws records nothing, so the second worker runs', async () => {
    const { ran } = await pair(() => {
      throw new Error('statement timeout');
    }, answer({ accounts: 1 }));
    expect(ran).toEqual(['IL', 'US']);
    expect((await rows()).length).toBe(1);
  });

  it('R6: the next bucket runs again', async () => {
    await pair(answer({ accounts: 2 }), answer({ accounts: 2 }));
    const { ran } = await (async () => {
      const ran: string[] = [];
      const w = cycle({ name: 'projection-card-sweep', scope: 'club', everyMs: CYCLE_BUCKET_MS, run: async () => (ran.push('IL'), answer({ accounts: 2 })), recorded: cardSweepRecorded }, pgCycleLog(cdb), () => new Date('2026-12-13T12:00:00Z'));
      await w.run();
      return { ran };
    })();
    expect(ran).toEqual(['IL']);
    expect(await rows()).toEqual(['projection-card-sweep@2026-12-13T06:00:00.000Z', 'projection-card-sweep@2026-12-13T12:00:00.000Z']);
  });

  it('R7: the grid is fixed: a run at 05:59 and one at 06:01 are different buckets', async () => {
    const { ran } = await pair(answer({ accounts: 2 }), answer({ accounts: 2 }), ['2026-12-13T05:59:00Z', '2026-12-13T06:01:00Z']);
    expect(ran).toEqual(['IL', 'US']);
    expect(await rows()).toEqual(['projection-card-sweep@2026-12-13T00:00:00.000Z', 'projection-card-sweep@2026-12-13T06:00:00.000Z']);
  });

  it('pgCycleLog is insert-only for the app role and drops a second insert of one (job, bucket)', async () => {
    await cdb.query('delete from ops.job_cycle');
    const log = pgCycleLog(cdb);
    const b = new Date('2026-12-13T06:00:00Z');
    await log.record('j', b, new Date('2026-12-13T06:10:00Z'));
    await log.record('j', b, new Date('2026-12-13T09:10:00Z'));
    expect(await log.ran('j', b)).toBe(true);
    expect(await log.ran('j', new Date('2026-12-13T12:00:00Z'))).toBe(false);
    expect((await cdb.query<{ n: number }>('select count(*)::int as n from ops.job_cycle')).rows[0]!.n).toBe(1);
    await expect(cdb.asRole('club_app', (c) => c.query("update ops.job_cycle set run_at = now() where job = 'j'"))).rejects.toThrow(/permission denied/);
    await expect(cdb.asRole('club_app', (c) => c.query("delete from ops.job_cycle where job = 'j'"))).rejects.toThrow(/permission denied/);
    await expect(cdb.asRole('club_app', (c) => c.query("insert into ops.job_cycle (job, bucket_start, run_at) values ('j', '2026-12-13T06:00:00Z', now())"))).rejects.toThrow(/duplicate key/);
  });

  it('buildJobs registers projection-card-sweep through cycle(): with its flags off it runs, records nothing, and the next worker runs too', async () => {
    await cdb.query('delete from ops.job_cycle');
    const { registry } = createRegistry('sim');
    const mk = async (market: 'IL' | 'US', iso: string) => {
      const app = createApp({ db: cdb, registry, market, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => new Date(iso) });
      return buildJobs({ app, db: cdb, registry, market, clock: () => new Date(iso), runs: pgRunLog(cdb), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'projection-card-sweep')!;
    };
    expect(await (await mk('IL', '2026-12-13T06:10:00Z')).run()).toEqual({ skipped: 'flag_off' });
    expect(await (await mk('US', '2026-12-13T09:10:00Z')).run()).toEqual({ skipped: 'flag_off' });
    expect(await rows()).toEqual([]);
  }, 60_000);

  it('cardSweepRecorded counts a card as read unless it was unavailable or errored', () => {
    expect(cardSweepRecorded(answer({ accounts: 1 }))).toBe(true);
    expect(cardSweepRecorded(answer({ accounts: 1, rejected: 1 }))).toBe(true); // refused slices are a case in the queue, the card was read
    expect(cardSweepRecorded(answer({ accounts: 2, unavailable: 1, errors: 1 }))).toBe(false);
    expect(cardSweepRecorded(answer({}))).toBe(false);
    expect(cardSweepRecorded({ skipped: 'flag_off' })).toBe(false);
  });
});

// ---- the desktop handoff (T-1465): the steps are exact commands; the SQL ones are replayed here on PGlite -----------------
describe('desktop handoff T-1465 (TST-LED-004)', () => {
  const read = (dir: string) => {
    try {
      return readFileSync(new URL(`../../../handoff/${dir}/T-1465-job-cycle.md`, import.meta.url), 'utf8'); // done/ first, then desktop/ (handoff/README.md)
    } catch {
      return undefined;
    }
  };
  const handoff = read('done') ?? read('desktop')!;
  const steps = handoff
    .split('\n')
    .map((l) => /^(\d+)\. (.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[2]!);
  const psql = steps.filter((x) => x.startsWith('docker exec -i ') && x.includes(' -c "')).map((x) => /-c "(.*)"$/.exec(x)![1]!);

  it('has a unique container and port, used in every docker step', () => {
    const container = /docker run --name (\S+) .* -p (\d+):5432/.exec(steps[0]!);
    expect(container, 'step 1 is the docker run').not.toBeNull();
    const [, name, port] = container!;
    expect(name).toBe('t1465-pg');
    expect(port).toBe('5465');
    for (const other of readdirSync(new URL('../../../handoff/', import.meta.url), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md') && !f.includes('T-1465'))) {
      const text = readFileSync(new URL(`../../../handoff/${other}`, import.meta.url), 'utf8');
      expect(text, other).not.toContain('t1465-pg');
      expect(text, other).not.toContain('localhost:5465');
    }
    for (const x of steps.slice(1)) if (x.startsWith('docker exec') || x.startsWith('docker rm')) expect(x).toContain(name!);
    expect(steps.filter((x) => x.includes('localhost:')).every((x) => x.includes(`localhost:${port}/`))).toBe(true);
    expect(steps.at(-1)).toBe(`docker rm -f ${name}`);
  });

  it('applies the migrations twice (the second applies nothing), and puts each dependent SQL statement in its own psql -c', () => {
    const migrates = steps.filter((x) => x.startsWith('node db/migrate.mjs'));
    expect(migrates.length).toBe(2);
    expect(migrates[0]).toBe(migrates[1]);
    expect(psql.length).toBeGreaterThanOrEqual(7);
    for (const sql of psql) {
      const body = sql.replace(/^set role club_app; /, '');
      expect(body.includes(';'), `one statement per -c: ${sql}`).toBe(false);
      expect((sql.match(/\b(insert|update|delete|select)\b/gi) ?? []).length, sql).toBeGreaterThan(0);
    }
  });

  it('replayed on PGlite: the first insert and a second bucket succeed, a duplicate (job, bucket) is refused, UPDATE and DELETE are permission denied for club_app, the count is 2, club_app holds exactly INSERT and SELECT', async () => {
    const pdb = await createTestDatabase();
    try {
      const out: string[] = [];
      for (const sql of psql) {
        const asApp = sql.startsWith('set role club_app; ');
        const body = sql.replace(/^set role club_app; /, '');
        const res = await (asApp ? pdb.asRole('club_app', (c) => c.query<Record<string, unknown>>(body)) : pdb.query<Record<string, unknown>>(body)).then(
          (r) => `ok ${JSON.stringify(r.rows)}`,
          (e: unknown) => `ERR ${e instanceof Error ? e.message : String(e)}`,
        );
        out.push(res);
      }
      const verdict = (re: RegExp) => out.filter((o) => re.test(o)).length;
      expect(verdict(/^ERR .*duplicate key/)).toBe(1);
      expect(verdict(/^ERR .*permission denied/)).toBe(2);
      expect(out.filter((o) => o.startsWith('ok')).length).toBe(psql.length - 3);
      expect(out.some((o) => o.includes('"count":"2"') || o.includes('"count":2'))).toBe(true);
      expect(out.at(-1)).toMatch(/INSERT/);
      expect(out.at(-1)).toMatch(/SELECT/);
      expect(out.at(-1)).not.toMatch(/UPDATE|DELETE/);
    } finally {
      await pdb.close();
    }
  }, 60_000);
});

// T-1483 (REQ-LED-004, REQ-WAL-003): where `funding` is bound to crowded the hosted-load recon reconciles it, so partner-recon stands down
// (recorded, no vendor call, no case); the binding is read on every run, and any other port with no statement listing still fails loud.
describe('partner-recon on a crowded funding binding (T-1483, TST-LED-004)', () => {
  let rdb: TestDatabase;
  let now = new Date('2026-11-10T03:30:00Z'); // 05:30 in Israel
  let registry: ReturnType<typeof createRegistry>['registry'];
  let sim: ReturnType<typeof createRegistry>['simulators']['simulators']['funding'];
  let calls = 0;
  // A funding port with no `listSettled` (as CrowdedHostedFunding) that counts any call made on it.
  const noStatementPort = new Proxy({}, { get: (_t, prop) => (prop === 'listSettled' || prop === 'then' || typeof prop === 'symbol' ? undefined : () => { calls += 1; throw new Error(`unexpected port call ${String(prop)}`); }) }) as never;
  let app: ReturnType<typeof createApp>;
  const jobFor = (market: 'US' | 'IL'): Job => buildJobs({ app, db: rdb, registry, market, clock: () => now, runs: pgRunLog(rdb), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'partner-recon')!;
  const bind = (market: 'US' | 'IL', provider: string) => registry.bind({ capability: 'funding', market, provider, mode: 'sandbox' });
  const cases = async () => (await rdb.query<{ dedupe_key: string; payload: Record<string, string> }>(`select dedupe_key, payload from ops.case where kind = 'recon_break' order by dedupe_key`)).rows;
  const ran = async (job: string, day: string) => (await rdb.query(`select 1 from ops.job_run where job = $1 and run_date = $2`, [job, day])).rowCount;
  const charge = (minor: bigint, key: string) => sim.createLoad({ customerId: 'c', method: 'card', amount: money(minor, 'USD'), paymentMethodId: 'pm_ok' }, key);

  beforeAll(async () => {
    rdb = await createTestDatabase();
    const simClock = fixedClock('2026-11-09T10:00:00Z') as AdvanceableClock;
    const made = createRegistry('sim', simClock);
    registry = made.registry;
    sim = made.simulators.simulators.funding;
    registry.register('funding', 'crowded', () => noStatementPort);
    registry.register('funding', 'other', () => noStatementPort);
    app = createApp({ db: rdb, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now });
  }, 60_000);
  afterAll(async () => rdb.close());

  it('P1: skips a market bound to crowded: no port call, no case, and the run is recorded for the day', async () => {
    bind('IL', 'crowded');
    now = new Date('2026-11-09T03:30:00Z');
    expect(await jobFor('IL').run()).toEqual({ runDate: '2026-11-09', skipped: 'crowded_hosted_recon' });
    expect(calls).toBe(0);
    expect((await rdb.query('select 1 from ops.case')).rowCount).toBe(0);
    expect(await ran('IL:partner-recon', '2026-11-09')).toBe(1);
  });

  it('P2: a crowded binding in US only skips the US run, while the IL simulator run reconciles as before', async () => {
    bind('IL', 'simulator');
    bind('US', 'crowded');
    now = new Date('2026-11-10T03:30:00Z');
    const ghost = await charge(2_345n, 'partner-recon-ghost-t1483'); // settled 2026-11-09 at the vendor, never journaled
    expect(await jobFor('US').run()).toEqual({ runDate: '2026-11-10', skipped: 'crowded_hosted_recon' });
    expect(await cases()).toEqual([]);
    expect(await jobFor('IL').run()).toMatchObject({ runDate: '2026-11-10', breaks: 1 });
    expect(await cases()).toEqual([{ dedupe_key: `recon:simulator:${ghost.loadId}:2026-11-10`, payload: expect.objectContaining({ reason: 'missing_journal', externalId: ghost.loadId }) }]);
    expect(await ran('US:partner-recon', '2026-11-10')).toBe(1);
    expect(await ran('IL:partner-recon', '2026-11-10')).toBe(1);
  });

  it('P3: a funding port that is not crowded and lists no statement still throws VALIDATION_FAILED and records no run', async () => {
    bind('IL', 'other');
    now = new Date('2026-11-12T03:30:00Z');
    await expect(jobFor('IL').run()).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: 'The funding port lists no statement' });
    expect(await ran('IL:partner-recon', '2026-11-12')).toBe(0);
    expect(calls).toBe(0);
  });

  it('P4: the binding is read on each run: crowded one day, the simulator the next', async () => {
    const job = jobFor('IL'); // built once: a binding read at build would not change below
    bind('IL', 'crowded');
    now = new Date('2026-11-13T03:30:00Z');
    expect(await job.run()).toEqual({ runDate: '2026-11-13', skipped: 'crowded_hosted_recon' });
    bind('IL', 'simulator');
    now = new Date('2026-11-14T03:30:00Z');
    expect(await job.run()).toMatchObject({ runDate: '2026-11-14', breaks: 0 });
    expect(await ran('IL:partner-recon', '2026-11-13')).toBe(1);
    expect(await ran('IL:partner-recon', '2026-11-14')).toBe(1);
  });
});

// T-1476: the markets whose funding is bound to crowded, and that buildJobs hands them to the US banking recon.
describe('J1: crowdedFundingMarkets (T-1476, TST-LED-004)', () => {
  it('lists the markets whose funding binding is crowded, as the registry holds it now', () => {
    const { registry, simulators } = createRegistry('sim');
    expect(crowdedFundingMarkets(registry)).toEqual([]);
    registry.register('funding', 'crowded', () => simulators.simulators.funding);
    registry.bind({ capability: 'funding', market: 'US', provider: 'crowded', mode: 'sandbox' });
    expect(crowdedFundingMarkets(registry)).toEqual(['US']);
    registry.bind({ capability: 'funding', market: 'IL', provider: 'crowded', mode: 'sandbox' });
    expect(crowdedFundingMarkets(registry)).toEqual(['US', 'IL']);
  });

  it('buildJobs gives UsBankingRecon crowdedFundingMarkets(registry), not a constant', () => {
    const source = readFileSync(new URL('./jobs.ts', import.meta.url), 'utf8');
    const call = /new UsBankingRecon\(([^;]*)\);/.exec(source)?.[1] ?? '';
    expect(call).toContain('() => crowdedFundingMarkets(registry)');
  });
});

// T-1520 (owner decision F7): `us-banking-recon` runs on `institutions.usBankingRecon` or `institutions.usBanking`; the funding sweep stays on `institutions.usBanking` alone.
describe('recon-only flag (T-1520, TST-LED-004)', () => {
  // Flags are club-wide and read on every run. Like StaticFlags, the stub refuses a key that is not in config/flags.json.
  class MutableFlags implements FeatureFlags {
    private readonly on = new Set<string>();
    private readonly known = new Set(loadRegistry().map((r) => r.key));
    set(...keys: string[]): void {
      for (const k of keys) if (!this.known.has(k)) throw new Error(`Unknown flag ${k}: flags live only in config/flags.json (constitution art. 8)`);
      this.on.clear();
      for (const k of keys) this.on.add(k);
    }
    isOn(key: string): boolean {
      return this.on.has(key);
    }
    keys(): readonly string[] {
      return [...this.known];
    }
  }
  const RECON = 'institutions.usBankingRecon';
  const BANKING = 'institutions.usBanking';
  const WRITES = ['createEntity', 'createSubAccount', 'createCollection', 'createPaymentPage', 'sendAch', 'cancelAch', 'bookTransfer'] as const;
  let rdb: TestDatabase;
  let flags: MutableFlags;
  let jobs: Job[];
  let day = 2;
  let now = new Date('2026-11-02T03:30:00Z'); // 05:30 in Israel, past the 03:00 run time
  let sweep: ReturnType<typeof vi.spyOn>;
  let reads: { collectPayments: ReturnType<typeof vi.spyOn>; transactions: ReturnType<typeof vi.spyOn> };
  let writes: Record<(typeof WRITES)[number], ReturnType<typeof vi.spyOn>>;
  const job = (name: string): Job => jobs.find((j) => j.name === name)!;
  const writeCalls = () => Object.fromEntries(WRITES.map((w) => [w, writes[w].mock.calls.length]));
  const noWrites = Object.fromEntries(WRITES.map((w) => [w, 0]));
  const NO_SWEEP = { sent: 0, polled: 0, errors: 0, blocked: 0, errorClasses: [] };

  beforeAll(async () => {
    rdb = await createTestDatabase();
    flags = new MutableFlags();
    flags.set(BANKING);
    const made = createRegistry('sim', fixedClock('2026-11-01T09:00:00Z') as AdvanceableClock);
    const app = createApp({ db: rdb, registry: made.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags });
    const inst = uuidv7(now);
    await rdb.query(`insert into org.institution (id, name, market) values ($1, 'Recon Flag School', 'IL')`, [inst]);
    await decideKyb(rdb, inst);
    await app.services.usBanking.link(inst, uuidv7(now), { holder: 'institution', usEntity: { legalName: 'American Friends of Recon Flag School', ein: '12-3456789' } }, 'recon-flag-link-1', '198.51.100.4', now);
    const entityRef = (await rdb.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'institution_us_banking' and entity_id = $1`, [inst])).rows[0]!.external_id;
    made.simulators.simulators['institution-banking'].decide(entityRef);
    await app.services.usBanking.read(inst, now);
    // Installed after the rig's link and approval, so their writes are not counted.
    const port = made.registry.resolve<InstitutionBankingPort>('institution-banking', 'IL');
    reads = { collectPayments: vi.spyOn(port, 'collectPayments'), transactions: vi.spyOn(port, 'transactions') };
    writes = Object.fromEntries(WRITES.map((w) => [w, vi.spyOn(port, w)])) as typeof writes;
    sweep = vi.spyOn(app.services.usFunding, 'sweep');
    jobs = buildJobs({ app, db: rdb, registry: made.registry, market: 'IL', clock: () => now, runs: pgRunLog(rdb), catalogue: loadCatalogueConfig() });
  }, 120_000);
  afterAll(async () => rdb.close());
  // A new day each test: the nightly job runs once a day.
  beforeEach(() => {
    day += 1;
    now = new Date(`2026-11-${String(day).padStart(2, '0')}T03:30:00Z`);
    for (const spy of [sweep, ...Object.values(reads), ...Object.values(writes)]) spy.mockClear();
  });

  it('R1: only institutions.usBankingRecon on: the recon runs and reads, and writes nothing at the provider', async () => {
    flags.set(RECON);
    const report = await job('us-banking-recon').run();
    expect(report).not.toMatchObject({ skipped: 'flag_off' });
    expect(report).toMatchObject({ institutions: 1 });
    expect(reads.collectPayments).toHaveBeenCalled();
    expect(writeCalls()).toEqual(noWrites);
  });

  it('R2: only institutions.usBankingRecon on: the funding sweep does not run and nothing is written at the provider', async () => {
    flags.set(RECON);
    expect(await job('us-funding-sweep').run()).toEqual(NO_SWEEP);
    expect(sweep).not.toHaveBeenCalled();
    expect(writeCalls()).toEqual(noWrites);
  });

  it('R3: only institutions.usBanking on: the recon runs as in R1 and the sweep runs once for the market', async () => {
    flags.set(BANKING);
    const report = await job('us-banking-recon').run();
    expect(report).not.toMatchObject({ skipped: 'flag_off' });
    expect(report).toMatchObject({ institutions: 1 });
    expect(reads.collectPayments).toHaveBeenCalled();
    await job('us-funding-sweep').run();
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(sweep.mock.calls[0]![0]).toEqual(['IL']);
  });

  it('R4: both flags on: both run, the recon once (the second tick that day is idle) and the sweep once', async () => {
    flags.set(RECON, BANKING);
    expect(await job('us-banking-recon').run()).toMatchObject({ institutions: 1 });
    expect(await job('us-banking-recon').run()).toBe(IDLE);
    expect(reads.collectPayments).toHaveBeenCalledTimes(1);
    await job('us-funding-sweep').run();
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('R5: both flags off: the recon skips with no provider call and the sweep does not run', async () => {
    flags.set();
    expect(await job('us-banking-recon').run()).toMatchObject({ skipped: 'flag_off' });
    expect(await job('us-funding-sweep').run()).toEqual(NO_SWEEP);
    expect(reads.collectPayments).not.toHaveBeenCalled();
    expect(reads.transactions).not.toHaveBeenCalled();
    expect(sweep).not.toHaveBeenCalled();
  });

  it('R6: read per run, not at build: the recon flag off on one day skips and on the next runs, with the same jobs', async () => {
    const same = job('us-banking-recon');
    flags.set();
    expect(await same.run()).toMatchObject({ skipped: 'flag_off' });
    expect(reads.collectPayments).not.toHaveBeenCalled();
    day += 1;
    now = new Date(`2026-11-${String(day).padStart(2, '0')}T03:30:00Z`);
    flags.set(RECON);
    expect(await same.run()).toMatchObject({ institutions: 1 });
    expect(reads.collectPayments).toHaveBeenCalled();
  });
});

// T-2298: one worker, two markets. Everything goes through `buildJobs`, so the list and each market's binding are the ones the worker uses.
describe('a worker covers the institutions of each market it is told to (T-2298, TST-INS-022, TST-INS-026, TST-NOT-003)', () => {
  const NOW = new Date('2026-11-10T10:00:00Z'); // 12:00 in Israel, past every nightly slot
  let tdb: TestDatabase;
  let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;
  beforeAll(async () => {
    tdb = await createTestDatabase();
    signingKey = await generateSigningKey();
  }, 60_000);
  afterAll(async () => tdb.close());

  it('with the list IL,US each of the five jobs reads a US institution through the US binding; with it unset none does', async () => {
    const { registry, simulators } = createRegistry('sim', fixedClock('2026-11-09T09:00:00Z') as AdvanceableClock);
    // Each market has an adapter of its own, so a read through the wrong one is seen.
    const usBank = simulators.simulators['institution-banking'];
    const usMember = new MemberAccountSimulator();
    registry.register('institution-banking', 'bank-us', () => usBank);
    registry.bind({ capability: 'institution-banking', market: 'US', provider: 'bank-us', mode: 'sim' });
    registry.register('institution-banking', 'bank-il', () => new InstitutionBankingSimulator());
    registry.bind({ capability: 'institution-banking', market: 'IL', provider: 'bank-il', mode: 'sim' });
    registry.register('kyb', 'kyb-us', () => simulators.simulators.kyb);
    registry.bind({ capability: 'kyb', market: 'US', provider: 'kyb-us', mode: 'sim' });
    registry.register('member-account', 'bank-us', () => usMember);
    registry.bind({ capability: 'member-account', market: 'US', provider: 'bank-us', mode: 'sim' });
    registry.register('member-account', 'bank-il', () => new MemberAccountSimulator());
    registry.bind({ capability: 'member-account', market: 'IL', provider: 'bank-il', mode: 'sim' });
    const flags = new StaticFlags(undefined, { 'institutions.usBanking': true, 'institutions.kyb.checks': true, 'ledger.projection': true, 'wallet.perDiem': true, 'notify.memberMail': true });
    const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
    const app = createApp({ db: tdb, registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags, pii, identity: new PostgresIdentityRepository(tdb, pii) });
    const jobsWith = (institutionMarkets?: readonly Market[]) =>
      buildJobs({ app, db: tdb, registry, market: 'IL', ...(institutionMarkets ? { institutionMarkets } : {}), clock: () => NOW, runs: { ranOn: async () => false, record: async () => undefined }, catalogue: loadCatalogueConfig() });

    const [inst, party, enrolment] = [uuidv7(NOW), uuidv7(NOW), uuidv7(NOW)];
    await tdb.query(`insert into org.institution (id, name, market) values ($1, 'US Example School', 'US')`, [inst]);
    await decideKyb(tdb, inst);
    await app.services.usBanking.link(inst, party, { holder: 'institution', usEntity: { legalName: 'US Example School', ein: '12-3456789' } }, 'two-markets-link-1', '198.51.100.4', NOW);
    const entityRef = (await tdb.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'institution_us_banking' and entity_id = $1`, [inst])).rows[0]!.external_id;
    usBank.decide(entityRef);
    await app.services.usBanking.read(inst, NOW);
    await app.services.identity.createUser({ partyId: party, phone: '+972504000001', status: 'active', roles: [], createdAt: NOW.toISOString() });
    await app.services.fundingDetails.set(party, { firstName: 'Dana', lastName: 'Levi', email: 'two.markets@example.test' }, NOW);
    await tdb.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, inst, party]);
    await tdb.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ('perdiem_open_attempt', $1, 1, 'attempt', $2)`, [enrolment, NOW]);
    await linkRef(tdb, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: 'bank-us', externalId: 'acc-two-markets' });
    const swept = vi.spyOn(app.services.usFunding, 'sweep');
    const projected = async () => (await tdb.query<{ kind: string }>('select kind from ledger.projection_account order by kind')).rows.map((r) => r.kind);

    const run = async (jobs: Job[], name: string) => (await jobs.find((j) => j.name === name)!.run()) as Record<string, unknown>;
    const unset = jobsWith();
    expect(await run(unset, 'us-banking-recon')).toMatchObject({ institutions: 0 });
    expect(await run(unset, 'kyb-rescreen')).toMatchObject({ institutions: 0 });
    await run(unset, 'us-funding-sweep');
    expect(swept.mock.lastCall![0]).toEqual(['IL']);
    await run(unset, 'projection-backfill');
    expect(await projected()).toEqual([]);
    expect(await run(unset, 'per-diem-notices')).not.toHaveProperty('mails');

    const both = jobsWith(['IL', 'US']);
    expect(await run(both, 'us-banking-recon')).toMatchObject({ institutions: 1, outages: 0 });
    expect(await run(both, 'kyb-rescreen')).toMatchObject({ institutions: 1, failed: 0 });
    expect((await app.services.institutionKyb.record(inst)).checks.filter((c) => c.kind === 'sanctions').map((c) => c.provider)).toEqual(['kyb-us']);
    await run(both, 'us-funding-sweep');
    expect(swept.mock.lastCall![0]).toEqual(['IL', 'US']);
    await run(both, 'projection-backfill');
    expect(await projected()).toEqual(['home', 'per_diem']);
    expect(await run(both, 'per-diem-notices')).toMatchObject({ mails: { opened: 1 } });
  });

  it("the worker gives its jobs the list of its config, and its production check reads each of those markets' bindings", () => {
    const source = read('main.ts');
    expect(source).toContain('institutionMarkets: config.INSTITUTION_MARKETS');
    expect(source).toMatch(/for \(const market of config\.INSTITUTION_MARKETS\) await assertProdSimulatorsSafe\(config\.APP_ENV, registry, market, bootFlags\)/);
  });
});

// ---- T-1852 (REQ-NOT-001, TST-NOT-001): the queued notices are released every minute --------------------------------------
// Two workers (two markets) share one database and one queue. A stored notice carries no market, so the job is the club's and any worker releases
// any notice, through its own market's `notify` binding. The port here keeps no keys, so a second send of one notice always shows.
describe('notice-release (T-1852)', () => {
  const NIGHT = new Date('2026-11-01T21:30:00Z'); // 23:30 in Israel
  const MORNING = new Date('2026-11-02T05:00:00Z'); // 07:00 in Israel
  const later = (d: Date, ms: number) => new Date(d.getTime() + ms);
  let ndb: TestDatabase;
  let identity: PostgresIdentityRepository;
  let prefs: PostgresPreferenceStore;
  let now = NIGHT;
  let sent: (Notification & { by: Market })[] = [];
  let answer: (n: Notification) => void = () => undefined;
  const workers = {} as Record<'IL' | 'US', Job>;
  let il: ReturnType<typeof createApp>;
  let ilRegistry: ReturnType<typeof createRegistry>['registry'];
  const lines: string[] = [];

  const portOf = (by: Market): NotifyPort => ({
    send: async (n) => {
      answer(n);
      sent.push({ ...n, by });
      return { messageId: `m-${sent.length}`, channel: n.channel, status: 'sent' };
    },
    getDelivery: () => Promise.reject(new Error('not used')),
  });

  beforeAll(async () => {
    ndb = await createTestDatabase();
    const key = () => new Secret(randomBytes(32).toString('base64'));
    identity = new PostgresIdentityRepository(ndb, createPiiCipher({ dataKey: key(), indexKey: key() }));
    prefs = new PostgresPreferenceStore(ndb);
    for (const market of ['IL', 'US'] as const) {
      const { registry } = createRegistry('sim');
      for (const m of ['IL', 'US'] as const) {
        registry.register('notify', `recorder-${m}`, () => portOf(m));
        registry.bind({ capability: 'notify', market: m, provider: `recorder-${m}`, mode: 'sim' });
      }
      const app = createApp({ db: ndb, registry, market, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', identity, clock: () => now });
      if (market === 'IL') [il, ilRegistry] = [app, registry];
      workers[market] = buildJobs({ app, db: ndb, registry, market, clock: () => now, runs: pgRunLog(ndb), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'notice-release')!;
    }
  }, 60_000);
  afterAll(async () => ndb.close());
  beforeEach(async () => {
    await ndb.query('truncate notify.queued_notice');
    now = NIGHT;
    sent = [];
    answer = () => undefined;
    lines.length = 0;
    vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line));
  });
  afterEach(() => vi.restoreAllMocks());

  let members = 0;
  async function member(): Promise<{ partyId: string; phone: string }> {
    const [partyId, phone] = [uuidv7(), `+97250${String(1_852_000 + ++members)}`];
    await identity.createUser({ partyId, phone, status: 'active', roles: [], createdAt: NIGHT.toISOString() });
    return { partyId, phone };
  }
  /** Stores a notice as a sender does, at the present time of the test. */
  async function queue(partyId: string, o: Partial<GateNotice> = {}): Promise<void> {
    const gate = new NoticeGate({ db: ndb, identity, port: portOf('IL'), optOuts: il.services.phoneOptOuts, clock: () => now });
    const n: GateNotice = { channel: 'sms', template: 'money.p2p_received', category: 'money', data: { transferId: uuidv7() }, amount: money(5_000n, 'USD'), ...o };
    expect(await gate.send(partyId, n, `t1852-${uuidv7()}`, now)).toMatchObject({ action: 'queued' });
  }
  const NONE = { sent: 0, dropped: 0, moved: 0, failed: 0, purged: 0 };

  it("a text queued at 23:30 goes out at the first run after 07:00 in the member's time zone, once", async () => {
    const [il, ny] = [await member(), await member()];
    await prefs.set(ny.partyId, { timeZone: 'America/New_York' }, now);
    await queue(il.partyId);
    now = new Date('2026-11-02T04:30:00Z'); // 23:30 in New York
    await queue(ny.partyId);
    now = later(MORNING, -1);
    expect(await workers.IL.run()).toEqual(NONE);
    now = later(MORNING, 30_000);
    expect(await workers.IL.run()).toEqual({ ...NONE, sent: 1 });
    expect(sent).toMatchObject([{ to: il.phone, template: 'money.p2p_received', data: { amount: '$50.00' } }]);
    now = new Date('2026-11-02T11:59:59Z');
    expect(await workers.IL.run()).toEqual(NONE);
    now = new Date('2026-11-02T12:00:30Z'); // 07:00:30 in New York
    expect(await workers.IL.run()).toEqual({ ...NONE, sent: 1 });
    now = later(now, 3 * 86_400_000);
    expect(await workers.IL.run()).toEqual(NONE);
    expect(sent.map((n) => n.to)).toEqual([il.phone, ny.phone]);
  });

  it("two markets' workers at once send each notice once, each through its own market's binding", async () => {
    const all = [await member(), await member(), await member(), await member()];
    for (const m of all) await queue(m.partyId);
    now = MORNING;
    const reports = (await Promise.all([workers.IL.run(), workers.US.run()])) as (typeof NONE)[];
    expect(reports.map((r) => r.sent).reduce((a, b) => a + b)).toBe(4);
    expect(sent.map((n) => n.to).sort()).toEqual(all.map((m) => m.phone).sort());
    for (const [i, by] of (['IL', 'US'] as const).entries()) expect(sent.filter((n) => n.by === by)).toHaveLength(reports[i]!.sent);
    sent = [];
    now = NIGHT;
    await queue(all[0]!.partyId);
    now = later(MORNING, 60_000);
    expect(await workers.US.run()).toEqual({ ...NONE, sent: 1 });
    expect(sent).toMatchObject([{ to: all[0]!.phone, by: 'US' }]);
  });

  it("what the sweeps' own services tell at 02:00 goes through the queue: a text waits for this job, a push does not (T-1853)", async () => {
    const [recipient, payer] = [await member(), await member()];
    await identity.upsertDevice({ partyId: payer.partyId, deviceId: 'd1', firstSeenAt: NIGHT.toISOString(), lastSeenAt: NIGHT.toISOString(), pushToken: 'ExponentPushToken[payer]' });
    now = new Date('2026-11-02T00:00:00Z');
    const transfer = (o: Partial<Transfer>) => ({ id: uuidv7(now), idempotencyKey: `sweep-${uuidv7()}`, amount: money(5_000n, 'USD'), ...o }) as Transfer;
    const paid = transfer({ kind: 'p2p', fromPartyId: payer.partyId, toPartyId: recipient.partyId });
    const failed = transfer({ kind: 'payout', fromPartyId: payer.partyId });
    await il.services.p2p.notify(paid, paid.idempotencyKey, now);
    await (il.services.payouts as unknown as { tellPayer(t: Transfer, template: string, step: string, now: Date): Promise<void> }).tellPayer(failed, 'money.payout_failed', 'failed', now);
    expect(sent.map((n) => [n.to, n.template])).toEqual([['ExponentPushToken[payer]', 'money.payout_failed']]);
    now = MORNING;
    expect(await workers.US.run()).toEqual({ ...NONE, sent: 1 });
    expect(sent.slice(1)).toMatchObject([{ to: recipient.phone, template: 'money.p2p_received', data: { amount: '$50.00', transferId: paid.id } }]);
    expect(await workers.IL.run()).toEqual(NONE);
  });

  it('a run with nothing due sends nothing', async () => {
    expect(await workers.IL.run()).toEqual(NONE);
    await queue((await member()).partyId);
    expect(await workers.IL.run()).toEqual(NONE);
    expect(sent).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('one notice that fails does not stop the others, and the report counts each outcome', async () => {
    const [bad, optedOut, moved, good] = [await member(), await member(), await member(), await member()];
    for (const m of [bad, optedOut, moved, good]) await queue(m.partyId);
    await prefs.set(optedOut.partyId, { optOut: ['money'] }, now);
    await prefs.set(moved.partyId, { quietHours: { start: '06:00', end: '09:00' } }, now);
    answer = (n) => {
      if (n.to === bad.phone) throw new Error(`refused for ${n.to}`);
    };
    now = MORNING;
    expect(await workers.IL.run()).toEqual({ sent: 1, dropped: 1, moved: 1, failed: 1, purged: 0 });
    expect(sent.map((n) => n.to)).toEqual([good.phone]);
  });

  it('a waiting email goes to the address the member gave, and one whose answer was lost is counted and never sent again (T-2097)', async () => {
    const [good, bad] = [await member(), await member()];
    const address = (m: { phone: string }) => `m${m.phone.slice(1)}@example.test`;
    for (const m of [good, bad]) {
      await il.services.fundingDetails.set(m.partyId, { firstName: 'Dana', lastName: 'Levi', email: address(m) }, now);
      await queue(m.partyId, { channel: 'email' });
    }
    const asked: string[] = [];
    answer = (n) => {
      asked.push(n.to);
      if (n.to === address(bad)) throw new Error(`lost ${n.to}`);
    };
    const { job, failed } = counted();
    now = MORNING;
    expect(await job.run()).toEqual({ ...NONE, sent: 1, dropped: 1 });
    expect(sent).toMatchObject([{ channel: 'email', to: address(good), data: { amount: '$50.00' } }]);
    expect(failed()).toMatchObject([{ 'notice.failed': 1 }]);
    now = later(MORNING, 3_600_000);
    expect(await workers.IL.run()).toEqual(NONE);
    expect(asked.sort()).toEqual([address(good), address(bad)].sort());
    expect(lines.join()).not.toContain('example.test');
  });

  it('a request text whose payer joined the opt-out list, and one whose payer closed the account, are both dropped (T-2007)', async () => {
    const [off, gone] = [await member(), await member()];
    for (const m of [off, gone]) await queue(m.partyId, { template: 'p2p.request_received', data: { requestId: uuidv7() } });
    await il.services.phoneOptOuts.record(off.phone, { partyId: uuidv7(), role: 'system' }, now);
    await identity.setUserStatus(gone.partyId, 'closed');
    now = MORNING;
    expect(await workers.IL.run()).toEqual({ ...NONE, dropped: 2 });
    expect(sent).toEqual([]);
    expect(lines.map((l) => Object.keys(JSON.parse(l) as object))).toEqual([1, 2].map(() => ['level', 'event', 'noticeId', 'template', 'outcome']));
  });

  it('the log names no address and no data', async () => {
    const [good, bad] = [await member(), await member()];
    const reference = uuidv7();
    for (const m of [good, bad]) await queue(m.partyId, { data: { reference } });
    answer = (n) => {
      if (n.to === bad.phone) throw new Error(`refused for ${n.to}`);
    };
    const ids = (await ndb.query<{ id: string; party_id: string }>('select id, party_id from notify.queued_notice')).rows;
    const idOf = (m: { partyId: string }) => ids.find((r) => r.party_id === m.partyId)!.id;
    now = MORNING;
    await workers.IL.run();
    const line = (m: { partyId: string }, outcome: string) => ({ level: 'info', event: 'notice_released', noticeId: idOf(m), template: 'money.p2p_received', outcome });
    const byId = (a: { noticeId: string }, b: { noticeId: string }) => a.noticeId.localeCompare(b.noticeId);
    // The whole line, so nothing else is on it.
    expect(lines.map((l) => JSON.parse(l) as ReturnType<typeof line>).sort(byId)).toEqual([line(good, 'sent'), line(bad, 'failed')].sort(byId));
    for (const kept of [good.phone, bad.phone, good.partyId, bad.partyId, reference, '50.00']) expect(lines.join()).not.toContain(kept);
  });

  /** The IL worker's job with its metrics going to `metrics`. */
  const withMetrics = (metrics: ReturnType<typeof createMetrics>): Job => buildJobs({ app: il, db: ndb, registry: ilRegistry, market: 'IL', clock: () => now, runs: pgRunLog(ndb), catalogue: loadCatalogueConfig(), metrics }).find((j) => j.name === 'notice-release')!;
  function counted() {
    const written: Record<string, unknown>[] = [];
    const job = withMetrics(createMetrics({ write: (l) => void written.push(JSON.parse(l) as Record<string, unknown>) }));
    return { job, failed: () => written.filter((w) => 'notice.failed' in w) };
  }

  it('a provider that is down adds one to notice.failed for each notice; a send and a notice the member turned off add nothing (T-2153, TST-NOT-002)', async () => {
    const [a, b, off] = [await member(), await member(), await member()];
    for (const m of [a, b, off]) await queue(m.partyId);
    await prefs.set(off.partyId, { optOut: ['money'] }, now);
    answer = () => {
      throw new Error('down');
    };
    now = MORNING;
    const { job, failed } = counted();
    expect(await job.run()).toEqual({ ...NONE, dropped: 1, failed: 2 });
    expect(failed()).toMatchObject([{ 'notice.failed': 1 }, { 'notice.failed': 1 }]);
    answer = () => undefined;
    now = later(MORNING, 5 * 60_000);
    expect(await job.run()).toEqual({ ...NONE, sent: 2 });
    expect(failed()).toHaveLength(2);
  });

  it('a notice dropped after its last try adds one to notice.failed (T-2153, TST-NOT-002)', async () => {
    await queue((await member()).partyId);
    await ndb.query('update notify.queued_notice set attempts = 7');
    answer = () => {
      throw new Error('down');
    };
    now = MORNING;
    const { job, failed } = counted();
    expect(await job.run()).toEqual({ ...NONE, dropped: 1 });
    expect(failed()).toHaveLength(1);
  });

  it('a metric sink that throws changes nothing of the run (T-2153, TST-NOT-002)', async () => {
    for (let i = 0; i < 2; i += 1) await queue((await member()).partyId);
    answer = () => {
      throw new Error('down');
    };
    now = MORNING;
    let asked = 0;
    const broken = { ...createMetrics({ write: () => undefined }), put: () => { asked += 1; throw new Error('sink'); } };
    expect(await withMetrics(broken).run()).toEqual({ ...NONE, failed: 2 });
    expect(asked).toBe(2);
    expect(lines.map((l) => (JSON.parse(l) as { outcome: string }).outcome)).toEqual(['failed', 'failed']);
  });

  it('a run takes at most 200 notices, and the next run takes the rest', async () => {
    const m = await member();
    await queue(m.partyId);
    await ndb.query(
      `insert into notify.queued_notice (id, party_id, channel, template, category, data, idempotency_key, release_at, give_up_at, created_at)
       select gen_random_uuid(), party_id, channel, template, category, data, 'more-' || i, release_at, give_up_at, created_at from notify.queued_notice, generate_series(1, 200) i`,
    );
    now = MORNING;
    expect(await workers.IL.run()).toEqual({ ...NONE, sent: 200 });
    expect(await workers.IL.run()).toEqual({ ...NONE, sent: 1 });
  }, 60_000);

  it('the report has the number of finished notices deleted, each more than 90 days after it ended (T-2175)', async () => {
    const insert = (state: 'sent' | 'queued', done: Date | null) =>
      ndb.query(
        `insert into notify.queued_notice (id, party_id, channel, template, category, data, idempotency_key, release_at, give_up_at, state, done_at, created_at)
         values (gen_random_uuid(), gen_random_uuid(), 'sms', 'a.b', 'money', '{}', gen_random_uuid()::text, $1, $1, $2::notify.notice_state, $3, $4)`,
        [later(NIGHT, 3_600_000), state, done, NIGHT],
      );
    const ago = (days: number) => later(NIGHT, -days * 86_400_000);
    await insert('sent', ago(91));
    await insert('sent', ago(120));
    await insert('sent', ago(89));
    await insert('queued', null);
    expect(await workers.IL.run()).toEqual({ ...NONE, purged: 2 });
    expect(await workers.IL.run()).toEqual(NONE);
    expect((await ndb.query('select 1 from notify.queued_notice')).rows).toHaveLength(2);
  });

  it('a run that cannot read the queue is a failed job', async () => {
    const events: string[] = [];
    await ndb.query('alter table notify.queued_notice rename to away');
    try {
      const scheduler = new Scheduler([workers.IL], noLock, (event) => events.push(event));
      scheduler.start();
      await vi.waitFor(() => expect(events).not.toEqual([]), 5_000);
      await scheduler.stop();
    } finally {
      await ndb.query('alter table notify.away rename to queued_notice');
    }
    expect(events).toEqual(['job_failed']);
  });
});

// ---- T-2010 (REQ-NOT-001, TST-NOT-001): the jobs that tell a member read the zone of the phone's country ------------------------
describe("the notices of the composed app keep the quiet hours of a +1 member's country (T-2010)", () => {
  const NIGHT = new Date('2026-11-10T10:00:00Z'); // 05:00 in New York, 12:00 in Israel
  const MORNING = new Date('2026-11-10T12:00:00Z'); // 07:00 in New York
  const PROVIDER = 't2010-bank';
  let zdb: TestDatabase;
  let app: ReturnType<typeof createApp>;
  let jobs: Job[];
  let now = NIGHT;
  const sent: Notification[] = [];
  const bank = new MemberAccountSimulator(fixedClock(NIGHT.toISOString()) as AdvanceableClock);
  const run = (name: string) => jobs.find((j) => j.name === name)!.run();

  beforeAll(async () => {
    zdb = await createTestDatabase();
    const { registry } = createRegistry('sim', fixedClock(NIGHT.toISOString()) as AdvanceableClock);
    const port: NotifyPort = { send: async (n) => ({ messageId: `m-${sent.push(n)}`, channel: n.channel, status: 'sent' }), getDelivery: () => Promise.reject(new Error('not used')) };
    registry.register('notify', 't2010-notify', () => port);
    registry.bind({ capability: 'notify', market: 'US', provider: 't2010-notify', mode: 'sim' });
    registry.register('member-account', PROVIDER, () => bank);
    registry.bind({ capability: 'member-account', market: 'US', provider: PROVIDER, mode: 'sim' });
    const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true, 'wallet.perDiem': true });
    app = createApp({ db: zdb, registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags });
    jobs = buildJobs({ app, db: zdb, registry, market: 'US', clock: () => now, runs: pgRunLog(zdb), catalogue: loadCatalogueConfig() });
  }, 60_000);
  afterAll(async () => zdb.close());
  beforeEach(() => {
    now = NIGHT;
    sent.length = 0;
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  let members = 0;
  async function member() {
    const [partyId, phone] = [uuidv7(), `+1212555${String(2_010 + ++members)}`];
    await app.services.identity.createUser({ partyId, phone, status: 'active', roles: [], createdAt: NIGHT.toISOString() });
    return { partyId, phone };
  }

  it('the load notices', async () => {
    const m = await member();
    await app.services.loads.request(m.partyId, { memberPartyId: m.partyId, amount: { minor: '10000', currency: 'USD' }, method: 'ach', paymentMethodId: 'pm_declined' }, 't2010-load-1', now);
    now = new Date(NIGHT.getTime() + 60_000);
    expect(await run('load-sweep')).toMatchObject({ notices: { scanned: 1, deferred: 1, sent: 0 } });
    expect(sent).toEqual([]);
    now = MORNING;
    expect(await run('load-sweep')).toMatchObject({ notices: { scanned: 1, deferred: 0, sent: 1 } });
    expect(sent).toMatchObject([{ channel: 'sms', to: m.phone, template: 'wallet.load.failed' }]);
  });

  it('the per-diem notices', async () => {
    const m = await member();
    const [institution, enrolment] = [uuidv7(), uuidv7()];
    await zdb.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [institution]);
    await zdb.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, m.partyId]);
    bank.fundHome('h:t2010', money(100_000n, 'USD'));
    const opened = await bank.openAccount({ subjectId: enrolment, homeRef: 'h:t2010', owner: { firstName: 'Test', lastName: 'Owner', email: 'o@example.test', mobile: '+14155552010' } }, `perdiem-account:${enrolment}`);
    if (opened.status === 'owner_rejected') throw new Error('unexpected');
    await linkRef(zdb, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
    bank.credit(opened.accountRef, money(700n, 'USD'));
    now = new Date(NIGHT.getTime() + 60_000);
    expect(await run('per-diem-notices')).toMatchObject({ scanned: 1, deferred: 1, sent: 0 });
    expect(sent).toEqual([]);
    now = MORNING;
    expect(await run('per-diem-notices')).toMatchObject({ scanned: 1, deferred: 0, sent: 1 });
    expect(sent).toMatchObject([{ channel: 'sms', to: m.phone, template: 'wallet.perdiem.credit' }]);
  });

  it('the release of a stored text', async () => {
    const m = await member();
    await zdb.query(
      `insert into notify.queued_notice (id, party_id, channel, template, category, data, idempotency_key, release_at, give_up_at, created_at)
       values ($1, $2, 'sms', 'p2p.recipient_claimable', 'service', '{}', 't2010-stored', $3, $3::timestamptz + interval '48 hours', $3)`,
      [uuidv7(), m.partyId, now],
    );
    expect(await run('notice-release')).toEqual({ sent: 0, dropped: 0, moved: 1, failed: 0, purged: 0 });
    expect(await run('notice-release')).toEqual({ sent: 0, dropped: 0, moved: 0, failed: 0, purged: 0 });
    now = MORNING;
    expect(await run('notice-release')).toEqual({ sent: 1, dropped: 0, moved: 0, failed: 0, purged: 0 });
    expect(sent.map((n) => n.to)).toEqual([m.phone]);
  });
});

// ---- T-1854 (REQ-NOT-001, REQ-ESIM-003): the eSIM and billing jobs of the composed app tell through the gate --------------------
describe('the eSIM usage and billing jobs tell through the gate (T-1854)', () => {
  const NIGHT = new Date('2026-11-02T00:00:00Z'); // 02:00 in Israel
  let gdb: TestDatabase;
  let app: ReturnType<typeof createApp>;
  let jobs: Job[];
  const sent: Notification[] = [];
  const esim = new EsimSimulator(() => NIGHT);
  const run = (name: string) => jobs.find((j) => j.name === name)!.run();

  beforeAll(async () => {
    gdb = await createTestDatabase();
    const { registry } = createRegistry('sim', fixedClock(NIGHT.toISOString()) as AdvanceableClock);
    const port: NotifyPort = { send: async (n) => ({ messageId: `m-${sent.push(n)}`, channel: n.channel, status: 'sent' }), getDelivery: () => Promise.reject(new Error('not used')) };
    const billing = new BillingSimulator();
    for (const [capability, double, mode] of [['notify', port, 'sim'], ['esim', esim, 'sim'], ['billing', billing, 'sandbox']] as const) {
      registry.register(capability, `t1854-${capability}`, () => double);
      registry.bind({ capability, market: 'IL', provider: `t1854-${capability}`, mode });
    }
    const flags = new StaticFlags(undefined, { 'billing.stripe': true });
    app = createApp({ db: gdb, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NIGHT, flags });
    jobs = buildJobs({ app, db: gdb, registry, market: 'IL', clock: () => NIGHT, runs: pgRunLog(gdb), catalogue: loadCatalogueConfig() });
  }, 60_000);
  afterAll(async () => gdb.close());
  beforeEach(() => void (sent.length = 0));

  let devices = 0;
  /** A member with two devices, and the two tokens. */
  async function member() {
    const partyId = uuidv7();
    const tokens = [1, 2].map(() => `ExponentPushToken[t1854-${++devices}]`);
    for (const pushToken of tokens) await app.services.identity.upsertDevice({ partyId, deviceId: pushToken.slice(18, -1), firstSeenAt: NIGHT.toISOString(), lastSeenAt: NIGHT.toISOString(), pushToken });
    return { partyId, tokens };
  }

  it('low data on an eSIM: a push to each device at 02:00, and none to a member who turned service messages off', async () => {
    const [told, off] = [await member(), await member()];
    await new PostgresPreferenceStore(gdb).set(off.partyId, { optOut: ['service'] }, NIGHT);
    await gdb.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, cost_minor, price_minor, currency, synced_at) values ('esim:t1854', 'esim', 'simulator', 'IL-5GB-30D', 'IL 5 GB', 950, 1199, 'USD', $1)`, [NIGHT]);
    for (const m of [told, off]) {
      const { iccid } = await esim.order('IL-5GB-30D', `o-${m.partyId}`);
      esim.setUsage(iccid, 5_000);
      const id = uuidv7();
      await gdb.query(`insert into addons.addon_order (id, idempotency_key, member_party_id, sku, kind, provider, state, cost_minor, price_minor, list_price_minor, currency, fulfilment, market) values ($1, $2, $3, 'esim:t1854', 'esim', 'simulator', 'fulfilled', 950, 1199, 1199, 'USD', $4, 'IL')`, [id, `k-${id}`, m.partyId, JSON.stringify({ iccid })]);
    }
    expect(await run('esim-usage')).toEqual({ polled: 2, lowData: 1, expiring: 0, errors: 0 });
    expect(sent.map((n) => [n.template, n.to]).sort()).toEqual(told.tokens.map((to) => ['esim.low_data', to]));
    expect(await run('esim-usage')).toMatchObject({ polled: 2, lowData: 0 });
    expect(sent).toHaveLength(2);
  });

  it('a failed membership payment: a push to each device of the funder at 02:00, and none to a funder who turned money messages off', async () => {
    const [told, off] = [await member(), await member()];
    await new PostgresPreferenceStore(gdb).set(off.partyId, { optOut: ['money'] }, NIGHT);
    await app.services.plans.ensurePlan('club', 'Club');
    await app.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
    for (const m of [told, off]) {
      const membership = await app.services.memberships.create({ idempotencyKey: `m-${m.partyId}`, memberPartyId: uuidv7(), funderPartyId: m.partyId, funderEmail: 'funder@example.com', planCode: 'club' }, NIGHT);
      const subscriptionId = (await gdb.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'membership' and entity_id = $1`, [membership.id])).rows[0]!.external_id;
      const eventId = `evt_t1854_${m.partyId.slice(-12)}`;
      await app.services.inbound.record({ provider: 'stripe', eventId, signatureOk: true, payload: { event: { eventId, type: 'invoice.payment_failed', subscriptionId, attempt: 1 } }, receivedAt: NIGHT });
    }
    for (const applied of [2, 0]) expect(await run('billing-events')).toMatchObject({ active: true, applied, failed: [] });
    expect(sent.map((n) => [n.template, n.to]).sort()).toEqual(told.tokens.map((to) => ['billing.payment_failed', to]));
  });
});

// ---- T-1833 (REQ-ESIM-001): the `addon-fulfil` job of the composed app buys through this market's eSIM binding, under the API's flags ----
describe('addon-fulfil (T-1833, TST-ESIM-001)', () => {
  const NOW = new Date('2026-11-01T10:00:00Z');
  const on = new Set<string>();
  const flags: FeatureFlags = { isOn: (key) => on.has(key), keys: () => loadRegistry().map((r) => r.key) };
  const esim = new EsimSimulator(() => NOW);
  let adb: TestDatabase;
  let app: ReturnType<typeof createApp>;
  let jobs: Job[];
  let bought: ReturnType<typeof vi.spyOn>;
  const run = () => jobs.find((j) => j.name === 'addon-fulfil')!.run();

  beforeAll(async () => {
    adb = await createTestDatabase();
    const { registry } = createRegistry('sim');
    // IL alone is bound to this double: the job must buy from its own market's binding, under that provider's name.
    registry.register('esim', 't1833-esim', () => esim);
    registry.bind({ capability: 'esim', market: 'IL', provider: 't1833-esim', mode: 'sim' });
    app = createApp({ db: adb, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags });
    jobs = buildJobs({ app, db: adb, registry, market: 'IL', clock: () => NOW, runs: pgRunLog(adb), catalogue: loadCatalogueConfig() });
    await adb.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, cost_minor, price_minor, currency, synced_at) values ('esim:t1833', 'esim', 't1833-esim', 'IL-5GB-30D', 'IL 5 GB', 950, 1199, 'USD', $1)`, [NOW]);
    bought = vi.spyOn(esim, 'order');
  }, 60_000);
  afterAll(async () => adb.close());
  beforeEach(() => void bought.mockClear());

  /** A paid eSIM order of a new member, made while the flag is on. */
  async function charged() {
    on.add('esim.airalo');
    const { accounts, ledger, orders } = app.services;
    const memberPartyId = uuidv7();
    await accounts.provisionMember(memberPartyId);
    const wallet = await accounts.memberAccount(memberPartyId, 'wallet', 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    await ledger.post({ idempotencyKey: `fund:${memberPartyId}`, kind: 'load', postings: [{ accountId: partner, currency: 'USD', amountMinor: 2_000n }, { accountId: wallet, currency: 'USD', amountMinor: -2_000n }] });
    const order = await orders.create({ idempotencyKey: `t1833-${memberPartyId}`, memberPartyId, sku: 'esim:t1833' }, NOW);
    expect(order.state).toBe('charged');
    return order;
  }

  it('with the flag on a charged order is fulfilled by the job on the simulator', async () => {
    const order = await charged();
    expect(await run()).toEqual({ bought: 1, refunded: 0, cases: 0, skipped: 0, errors: 0 });
    expect(bought.mock.calls).toEqual([['IL-5GB-30D', `addon:${order.id}:0`]]);
    expect((await app.services.orders.get(order.id))?.state).toBe('fulfilled');
  });

  it('with the flag off it is not bought', async () => {
    const order = await charged();
    on.clear();
    expect(await run()).toEqual({ bought: 0, refunded: 0, cases: 0, skipped: 1, errors: 0 });
    expect(bought).not.toHaveBeenCalled();
    expect((await app.services.orders.get(order.id))?.state).toBe('charged');
  });

  it('an order that could not be handled is on the line of the run as one of its errors (T-2153, TST-ADM-005)', async () => {
    await charged();
    const get = vi.spyOn(app.services.orders, 'get').mockRejectedValueOnce(new Error('down'));
    try {
      expect(await printedLine(jobs.find((j) => j.name === 'addon-fulfil')!)).toMatchObject({ job: 'addon-fulfil', errors: 1 });
    } finally {
      get.mockRestore();
    }
  });
});

// ---- T-2025 (REQ-BIL-002): the billing job finishes the membership requests no answer reached -----------------------------------
describe('billing-events finishes unfinished membership requests (T-2025)', () => {
  const START = new Date('2026-11-10T09:00:00Z');

  it('sends a request older than 2 minutes again under its key, also while no billing event is applied', async () => {
    const udb = await createTestDatabase();
    try {
      let now = START;
      const { registry } = createRegistry('sim');
      const app = createApp({ db: udb, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now });
      const job = buildJobs({ app, db: udb, registry, market: 'IL', clock: () => now, runs: pgRunLog(udb), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'billing-events')!;
      await app.services.plans.ensurePlan('club', 'Club');
      await app.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
      const billing = registry.resolve<BillingPort>('billing', 'IL');
      const create = vi.spyOn(billing, 'createSubscription').mockRejectedValueOnce(new BillingError('PROVIDER_UNAVAILABLE', 'no answer'));
      const memberPartyId = uuidv7();
      await expect(app.services.memberships.create({ idempotencyKey: 'm-t2025', memberPartyId, funderPartyId: uuidv7(), funderEmail: 'f@example.com', planCode: 'club' }, START)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      now = new Date(START.getTime() + 3 * 60_000);
      expect(await job.run()).toMatchObject({ active: false, requests: { finished: 1, failed: 0, cased: 0 } });
      expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
      expect(await app.services.memberships.forMember(memberPartyId)).toMatchObject({ status: 'active' });
      create.mockRestore();
    } finally {
      await udb.close();
    }
  }, 60_000);

  it('finishes the requests before it applies the stored events, so a cancellation that waited out a long stop still lands', async () => {
    const udb = await createTestDatabase();
    try {
      let now = START;
      const { registry } = createRegistry('sim', fixedClock(START.toISOString()) as AdvanceableClock);
      const billing = new BillingSimulator();
      registry.register('billing', 't2025-billing', () => billing);
      registry.bind({ capability: 'billing', market: 'IL', provider: 't2025-billing', mode: 'sandbox' });
      const flags = new StaticFlags(undefined, { 'billing.stripe': true });
      const app = createApp({ db: udb, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags });
      const job = buildJobs({ app, db: udb, registry, market: 'IL', clock: () => now, runs: pgRunLog(udb), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'billing-events')!;
      await app.services.plans.ensurePlan('club', 'Club');
      await app.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
      const real = billing.createSubscription.bind(billing);
      let subscriptionId = '';
      vi.spyOn(billing, 'createSubscription').mockImplementationOnce(async (input, key) => {
        subscriptionId = (await real(input, key)).subscriptionId;
        throw new BillingError('PROVIDER_UNAVAILABLE', 'no answer');
      });
      const memberPartyId = uuidv7();
      await expect(app.services.memberships.create({ idempotencyKey: 'm-t2025-order', memberPartyId, funderPartyId: uuidv7(), funderEmail: 'f@example.com', planCode: 'club' }, START)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      // The vendor ended the subscription and said so; the worker was stopped for twenty hours from then.
      const price = { minor: '4900', currency: 'USD' };
      await app.services.inbound.record({ provider: 'stripe', eventId: 'evt_t2025_ended', signatureOk: true, payload: { event: { eventId: 'evt_t2025_ended', type: 'subscription.updated', subscription: { subscriptionId, customerId: 'cus', planCode: 'club', status: 'cancelled', price, termMonths: 10, currentPeriodEnd: START.toISOString() } } }, receivedAt: START });
      now = new Date(START.getTime() + 20 * 3_600_000);
      expect(await job.run()).toMatchObject({ active: true, applied: 1, skipped: 0, failed: [], requests: { finished: 1 } });
      expect(await app.services.memberships.forMember(memberPartyId)).toMatchObject({ status: 'cancelled' });
    } finally {
      await udb.close();
    }
  }, 60_000);
});

// ---- T-2104 (REQ-INS-006): the `allowance-pending` run also finishes the fee payments that stopped part way ----------------------
describe('allowance-pending finishes a stopped fee payment (T-2104, TST-INS-006)', () => {
  const NOW = new Date('2026-11-10T09:00:00Z');
  const ALLOWANCE = { recorded: 0, blocked: 0, paid: 0, failed: 0, notSent: 0, pending: 0, closed: 0 };
  /** How many rows of the fee step failed: a count, whatever its name suggests to the money lint. */
  const feeErrorsOf = (n: number) => ({ feeErrors: n });
  let fdb: TestDatabase;
  let app: ReturnType<typeof createApp>;
  let job: Job;

  beforeAll(async () => {
    fdb = await createTestDatabase();
    const { registry } = createRegistry('sim');
    app = createApp({ db: fdb, registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW });
    job = buildJobs({ app, db: fdb, registry, market: 'IL', clock: () => NOW, runs: pgRunLog(fdb), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'allowance-pending')!;
  }, 60_000);
  afterAll(async () => fdb.close());
  afterEach(() => vi.restoreAllMocks());

  /** A fee payment that stopped ten minutes ago, after its journal. */
  async function stopped() {
    const { accounts, ledger, transfers } = app.services;
    const [party, institution, fee] = [uuidv7(), uuidv7(), uuidv7()];
    const then = new Date(NOW.getTime() - 10 * 60_000);
    await fdb.query(`insert into org.institution (id, name, market) values ($1, 'Seminar Example', 'IL')`, [institution]);
    await fdb.query(`insert into org.fee_item (id, institution_id, member_party_id, description, amount_minor, currency, status, due_at) values ($1, $2, $3, 'Trip', 5000, 'ILS', 'due', '2026-11-30')`, [fee, institution, party]);
    await accounts.provisionMember(party);
    const made = await transfers.create({ idempotencyKey: `fee:${fee}`, kind: 'fee', fromPartyId: party, amount: money(5_000n, 'ILS') }, then);
    await transfers.apply(made.id, 'submit', then);
    const [wallet, master] = [await accounts.memberAccount(party, 'wallet', 'ILS'), await accounts.institutionAccount(institution, 'ILS')];
    await ledger.post({ idempotencyKey: `fee:${fee}`, kind: 'fee', effectiveAt: then, transferId: made.id, postings: [{ accountId: wallet, currency: 'ILS', amountMinor: 5_000n }, { accountId: master, currency: 'ILS', amountMinor: -5_000n }] });
    return async () => ({ fee: (await fdb.query<{ status: string }>('select status from org.fee_item where id = $1', [fee])).rows[0]!.status, transfer: (await transfers.get(made.id))!.state });
  }
  const PAID = { fee: 'paid', transfer: 'settled' };

  it('one run finishes it, and answers the counts of both passes; a run with nothing stopped answers the allowance counts alone', async () => {
    const read = await stopped();
    expect(await job.run()).toEqual({ ...ALLOWANCE, fees: { paid: 1, stopped: 0, errors: {} } });
    expect(await read()).toEqual(PAID);
    expect(await job.run()).toEqual(ALLOWANCE);
  });

  it('a fee pass whose rows all failed is still in the answer', async () => {
    const counts = { paid: 0, stopped: 0, errors: { Error: 1 } };
    vi.spyOn(app.services.collections, 'finishStopped').mockResolvedValueOnce(counts);
    expect(await job.run()).toEqual({ ...ALLOWANCE, fees: counts, ...feeErrorsOf(1) });
  });

  it('gives the number of errors of the fee step at the top, so the line of the run has it (T-2153, TST-ADM-005)', async () => {
    const fees = vi.spyOn(app.services.collections, 'finishStopped');
    fees.mockResolvedValueOnce({ paid: 0, stopped: 0, errors: { Error: 1 } });
    expect(await printedLine(job)).toMatchObject({ job: 'allowance-pending', ...feeErrorsOf(1) });
    fees.mockResolvedValueOnce({ paid: 0, stopped: 0, errors: { Error: 2, '23-505': 1 } });
    expect(await job.run()).toMatchObject(feeErrorsOf(3));
    fees.mockResolvedValueOnce({ paid: 1, stopped: 0, errors: {} });
    expect(await job.run()).not.toHaveProperty('feeErrors');
  });

  it('a throw in the allowance pass still runs the fee pass, and is rethrown', async () => {
    const read = await stopped();
    vi.spyOn(AllowancePendingJob.prototype, 'run').mockRejectedValueOnce(new Error('allowance pass'));
    await expect(job.run()).rejects.toThrow('allowance pass');
    expect(await read()).toEqual(PAID);
  });

  it('a throw in the fee pass comes after the allowance pass, and is rethrown', async () => {
    const allowance = vi.spyOn(AllowancePendingJob.prototype, 'run');
    const fees = vi.spyOn(app.services.collections, 'finishStopped').mockRejectedValueOnce(new Error('fee pass'));
    await expect(job.run()).rejects.toThrow('fee pass');
    expect(allowance).toHaveBeenCalledTimes(1);
    expect(fees).toHaveBeenCalledTimes(1);
  });

  it('when both throw, the first error is the one rethrown', async () => {
    vi.spyOn(AllowancePendingJob.prototype, 'run').mockRejectedValueOnce(new Error('allowance pass'));
    const fees = vi.spyOn(app.services.collections, 'finishStopped').mockRejectedValueOnce(new Error('fee pass'));
    await expect(job.run()).rejects.toThrow('allowance pass');
    expect(fees).toHaveBeenCalledTimes(1);
  });
});

// ---- T-2098 (REQ-NOT-003): the `per-diem-notices` run also sends the two emails to a member ----------------------
describe('per-diem-notices sends the emails to a member too (T-2098, TST-NOT-003)', () => {
  const NOW = new Date('2026-11-10T10:00:00Z'); // 12:00 in Israel
  const PROVIDER = 't2098-bank';
  const NOTICES = { scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 };
  const MAILS = { opened: 1, receipts: 0, sent: 1, queued: 0, dropped: 0, suppressed: 0, failed: 0 };
  const sent: Notification[] = [];
  let mdb: TestDatabase;
  let app: ReturnType<typeof createApp>;
  const jobWith = (over: Record<string, boolean>) => {
    const { registry } = createRegistry('sim');
    const port: NotifyPort = { send: async (n) => ({ messageId: `m-${sent.push(n)}`, channel: n.channel, status: 'sent' }), getDelivery: () => Promise.reject(new Error('not used')) };
    registry.register('notify', 't2098-notify', () => port);
    registry.bind({ capability: 'notify', market: 'IL', provider: 't2098-notify', mode: 'sim' });
    registry.register('member-account', PROVIDER, () => new MemberAccountSimulator());
    registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sim' });
    app = createApp({ db: mdb, registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, over), pii, identity: new PostgresIdentityRepository(mdb, pii) });
    return buildJobs({ app, db: mdb, registry, market: 'IL', clock: () => NOW, runs: pgRunLog(mdb), catalogue: loadCatalogueConfig() }).find((j) => j.name === 'per-diem-notices')!;
  };
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;

  beforeAll(async () => {
    mdb = await createTestDatabase();
    signingKey = await generateSigningKey();
  }, 60_000);
  afterAll(async () => mdb.close());
  beforeEach(() => void (sent.length = 0));
  afterEach(() => vi.restoreAllMocks());

  /** A member whose account was opened just now. */
  async function opened(): Promise<string> {
    const [partyId, institution, enrolment] = [uuidv7(), uuidv7(), uuidv7()];
    const email = `m${enrolment.slice(-6)}@example.test`;
    await app.services.identity.createUser({ partyId, phone: `+97250${String(3_000_000 + Math.floor(Math.random() * 999_999))}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
    await app.services.fundingDetails.set(partyId, { firstName: 'Dana', lastName: 'Levi', email }, NOW);
    await mdb.query(`insert into org.institution (id, name, market) values ($1, 'Seminar Example', 'IL')`, [institution]);
    await mdb.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, partyId]);
    await mdb.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ('perdiem_open_attempt', $1, 1, 'attempt', $2)`, [enrolment, NOW]);
    await linkRef(mdb, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: `acc-${enrolment}` });
    return email;
  }

  it('with the flag off the answer is that of the notices alone and no mail goes; on, one run sends it and says so', async () => {
    const off = jobWith({});
    const email = await opened();
    expect(await off.run()).toEqual(NOTICES);
    expect(sent).toEqual([]);
    const on = jobWith({ 'notify.memberMail': true });
    expect(await on.run()).toEqual({ ...NOTICES, mails: MAILS });
    expect(sent).toMatchObject([{ channel: 'email', to: email, template: 'account.per_diem_opened' }]);
    expect(await on.run()).toEqual(NOTICES);
  });

  it('a throw in the notices still sends the mails, and is rethrown, also when both throw', async () => {
    const job = jobWith({ 'notify.memberMail': true });
    const email = await opened();
    vi.spyOn(PerDiemNoticesJob.prototype, 'run').mockRejectedValue(new Error('notices pass'));
    await expect(job.run()).rejects.toThrow('notices pass');
    expect(sent.map((n) => n.to)).toEqual([email]);
    const mails = vi.spyOn(MemberMails.prototype, 'sweep').mockRejectedValueOnce(new Error('mails pass'));
    await expect(job.run()).rejects.toThrow('notices pass');
    expect(mails).toHaveBeenCalledTimes(1);
  });

  it('a throw in the mails comes after the notices, and is rethrown', async () => {
    const job = jobWith({ 'notify.memberMail': true });
    const order: string[] = [];
    vi.spyOn(PerDiemNoticesJob.prototype, 'run').mockImplementationOnce(async () => (order.push('notices'), NOTICES));
    vi.spyOn(MemberMails.prototype, 'sweep').mockImplementationOnce(async () => (order.push('mails'), Promise.reject(new Error('mails pass'))));
    await expect(job.run()).rejects.toThrow('mails pass');
    expect(order).toEqual(['notices', 'mails']);
  });
});
