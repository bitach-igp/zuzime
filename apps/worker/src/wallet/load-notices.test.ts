// TST-WAL-003 load notices in the worker (T-1783, REQ-WAL-003, REQ-NOT-001): the `load-sweep` job runs the money sweep first and then tells
// members of the loads that ended. The notice rules are T-1782's; these tests cover the hosting: the order, the isolation of the money sweep
// from the notice channel, the time limit, the lazy resolution and the unchanged errors. Time is a fake clock: no test waits.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import type { Database } from '@zuz/api/db';
import { createRegistry } from '@zuz/api/registry';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { createMetrics, money, uuidv7, type Metrics } from '@zuz/domain';
import { fixedClock, NotifyError, NotifySimulator, type AdvanceableClock, type Delivery, type Notification, type NotifyPort } from '@zuz/ports';
import { buildJobs, loadCatalogueConfig, pgRunLog } from '../jobs.ts';
import { DRAIN_MS } from '../main.ts';
import type { Job } from '../scheduler.ts';
import { LoadNoticesStep, NOTICE_BUDGET_MS, NOTICE_GRACE_MS, unrefTimer, type NoticeTime } from './load-notices.ts';
import { LoadWorkflow } from './load-workflow.ts';

const HOUR = 3_600_000;
/** 10:00 in New York: the members here have +1 numbers, and it is their day. */
const START = Date.parse('2026-11-02T15:00:00Z');
const PROVIDER = 'load-notice-channel';

/** Elapsed time and timers moved by hand. */
class FakeTime implements NoticeTime {
  private ms = 0;
  private timers: { at: number; fire: () => void }[] = [];
  elapsed = () => this.ms;
  timer = (ms: number, fire: () => void) => {
    const entry = { at: this.ms + ms, fire };
    this.timers.push(entry);
    return () => void (this.timers = this.timers.filter((t) => t !== entry));
  };
  get pending(): number {
    return this.timers.length;
  }
  advance(ms: number): void {
    this.ms += ms;
    for (const t of this.timers.filter((x) => x.at <= this.ms)) {
      this.timers = this.timers.filter((x) => x !== t);
      t.fire();
    }
  }
}

/** The simulator, with a send that can throw, take fake time, or not answer until released. */
class Channel extends NotifySimulator {
  calls = 0;
  throwAll = false;
  onSend: () => void = () => undefined;
  private held: { release: () => void } | undefined;
  private entered: (() => void) | undefined;
  private hangNext = false;
  /** The next send does not answer; resolves once it has been called. */
  hang(): Promise<void> {
    this.hangNext = true;
    return new Promise((r) => (this.entered = r));
  }
  release(): void {
    this.held!.release();
  }
  override async send(n: Notification, key: string): Promise<Delivery> {
    this.calls += 1;
    this.onSend();
    if (this.throwAll) throw new NotifyError('PROVIDER_UNAVAILABLE', 'Simulated channel outage');
    if (this.hangNext) {
      this.hangNext = false;
      await new Promise<void>((r) => {
        this.held = { release: r };
        this.entered!();
      });
    }
    return super.send(n, key);
  }
}

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

let day = 0;
let now: Date;
let seq = 0;
beforeEach(() => {
  day += 20;
  now = new Date(START + day * 24 * HOUR);
});
afterEach(() => vi.restoreAllMocks());

async function world(o: { flag?: boolean } = {}) {
  const lines: Record<string, unknown>[] = [];
  const metrics: Metrics = createMetrics({ write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>) });
  const errors = () => lines.filter((l) => 'provider.error' in l).map((l) => l['port']);
  const built = createRegistry('sim', fixedClock(new Date(START).toISOString()) as AdvanceableClock, {}, metrics);
  const channel = new Channel();
  built.registry.register('notify', PROVIDER, () => channel as NotifyPort);
  built.registry.bind({ capability: 'notify', market: 'US', provider: PROVIDER, mode: 'sim' });
  const flags = new StaticFlags(undefined, { 'wallet.enabled': o.flag ?? true, 'funding.ach': true });
  const app = createApp({ db, registry: built.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags });
  if (!(await db.query(`select 1 from billing.plan where code = 'club'`)).rowCount) await app.services.plans.ensurePlan('club', 'Zuz');
  const time = new FakeTime();
  const jobs = buildJobs({ app, db, registry: built.registry, market: 'US', clock: () => now, runs: pgRunLog(db), catalogue: loadCatalogueConfig(), metrics, loadNoticeTime: time });
  const job = (name: string): Job => jobs.find((j) => j.name === name)!;
  const phones: string[] = [];
  /** A bank load left on hold, or (`declined`) failed at once, by a new person with a phone. */
  const load = async (declined = false) => {
    const party = uuidv7(now);
    const phone = `+1212556${String(1000 + seq++)}`;
    phones.push(phone);
    await app.services.identity.createUser({ partyId: party, phone, status: 'active', roles: [], createdAt: now.toISOString() });
    const key = `worker-notice-${seq++}`;
    await app.services.loads.request(party, { memberPartyId: party, amount: { minor: money(10_000n, 'USD').minor.toString(), currency: 'USD' }, method: 'ach', paymentMethodId: declined ? 'pm_declined' : 'pm_bank' }, key, now);
    now = new Date(now.getTime() + 60_000);
    return { party, phone, transfer: (await app.services.transfers.byKey(key))! };
  };
  const cycle = () => job('load-sweep').run() as Promise<Record<string, unknown> & { notices: unknown }>;
  return { app, built, channel, time, job, load, cycle, errors, metrics, phones, flags };
}

const counts = (c: Record<string, unknown> = {}) => ({ scanned: 0, sent: 0, deferred: 0, suppressed: 0, failed: 0, ...c });

describe('TST-WAL-003 load notices in the worker (T-1783)', () => {
  it('a hold released by the hold job is told once on the next load sweep; a second cycle tells nothing', async () => {
    const w = await world();
    const held = await w.load();
    expect(held.transfer.state).toBe('pending_hold');
    expect((await w.cycle()).notices).toEqual(counts());
    now = new Date(now.getTime() + 10 * 24 * HOUR);
    await w.job('ach-release-holds').run();
    expect((await w.app.services.transfers.get(held.transfer.id))!.state).toBe('settled');

    const report = await w.cycle();
    expect(report.notices).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(w.channel.sent).toMatchObject([{ channel: 'sms', to: held.phone, template: 'wallet.load.released' }]);
    // The money sweep's report is there whole, and no member's data is beside it.
    expect(report).toMatchObject({ ranAt: now.toISOString(), attempted: 0, settled: 0, failed: 0, errors: [] });
    expect(JSON.stringify(report)).not.toContain(held.phone);
    expect((await w.cycle()).notices).toEqual(counts());
    expect(w.channel.sent).toHaveLength(1);
  });

  it('runs the money sweep first, then the notices', async () => {
    const w = await world();
    await w.load(true);
    const order: string[] = [];
    const sweep = LoadWorkflow.prototype.sweep;
    vi.spyOn(LoadWorkflow.prototype, 'sweep').mockImplementation(async function (this: LoadWorkflow) {
      const report = await sweep.call(this);
      order.push('money');
      return report;
    });
    w.channel.onSend = () => order.push('notice');
    await w.cycle();
    expect(order).toEqual(['money', 'notice']);
  });

  it('a notify port that throws leaves the sweep report as it was and counts one provider error; a cycle after the wait sends', async () => {
    const w = await world();
    await w.load(true);
    const money_ = await new LoadWorkflow(w.app.services.loads, w.built.registry.resolve('funding', 'US'), () => now).sweep();
    w.channel.throwAll = true;
    const { notices, followed, noticesSent, noticesFailed, ...report } = await w.cycle();
    expect(report).toEqual(money_);
    expect([noticesSent, noticesFailed]).toEqual([0, 1]);
    expect(followed).toMatchObject({ taken: 0, errors: [] });
    expect(notices).toEqual(counts({ scanned: 1, failed: 1 }));
    expect(w.errors()).toEqual(['notify']);
    w.channel.throwAll = false;
    now = new Date(now.getTime() + 5 * 60_000); // T-2152: the send got no answer, so its next try waits
    expect((await w.cycle()).notices).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(w.errors()).toEqual(['notify']);
  });

  it('a notice step that itself throws is caught and counted, and the report stands', async () => {
    const w = await world();
    vi.spyOn(w.flags, 'isOn').mockRejectedValue(new Error('+12125550000 unreadable'));
    vi.spyOn(LoadWorkflow.prototype, 'sweep').mockResolvedValue({ attempted: 3 } as never);
    const report = await w.cycle();
    expect(report).toEqual({ attempted: 3, followed: expect.any(Object), notices: { error: true } });
    expect(w.errors()).toEqual(['notify']);
  });

  it('a notify port that cannot be built is caught and counted, and the next run builds it again', async () => {
    const providerError = vi.fn();
    let builds = 0;
    const step = new LoadNoticesStep({
      db,
      flags: { isOn: () => true },
      market: 'US',
      identity: {} as never,
      notify: () => {
        builds += 1;
        if (builds === 1) throw new Error('no adapter');
        return { send: async () => Promise.reject(new Error('unused')) };
      },
      metrics: { providerError },
      time: new FakeTime(),
    });
    expect(await step.run(new Date(0))).toEqual({ error: true });
    expect(providerError.mock.calls).toEqual([['notify']]);
    expect(await step.run(new Date(0))).toEqual({ scanned: 0, sent: 0, deferred: 0, suppressed: 0, failed: 0 });
    expect(builds).toBe(2);
    expect(providerError).toHaveBeenCalledTimes(1);
  });

  it('the whole step is shorter than the time a shutdown waits for running jobs', () => {
    expect([NOTICE_BUDGET_MS, NOTICE_GRACE_MS]).toEqual([10_000, 5_000]);
    expect(NOTICE_BUDGET_MS + NOTICE_GRACE_MS).toBeLessThan(DRAIN_MS);
  });

  it('starts no load after the budget', async () => {
    const w = await world();
    for (let i = 0; i < 4; i += 1) await w.load(true);
    w.channel.onSend = () => w.time.advance(NOTICE_BUDGET_MS / 2);
    expect((await w.cycle()).notices).toEqual(counts({ scanned: 4, sent: 2, stopped: 'budget' }));
    w.channel.onSend = () => undefined;
    expect((await w.cycle()).notices).toEqual(counts({ scanned: 2, sent: 2 }));
    expect(w.time.pending).toBe(0);
  });

  it('a send that never answers: the job answers at the limit, no second notice sweep starts, and the cycle after it ended sends again', async () => {
    const w = await world();
    await w.load(true);
    await w.load(true);
    const money_ = vi.spyOn(LoadWorkflow.prototype, 'sweep');
    const entered = w.channel.hang();
    let answered: unknown;
    const first = w.cycle().then((r) => (answered = r));
    await entered;
    w.time.advance(NOTICE_BUDGET_MS + NOTICE_GRACE_MS - 1);
    await new Promise((r) => setImmediate(r));
    expect(answered).toBeUndefined();
    w.time.advance(1);
    await first;
    expect(answered).toMatchObject({ attempted: 0, errors: [], notices: { unanswered: true } });
    expect(w.errors()).toEqual(['notify']);

    expect((await w.cycle()).notices).toEqual({ skipped: 'running' });
    expect(money_).toHaveBeenCalledTimes(2);
    expect(w.channel.calls).toBe(1);

    w.channel.release();
    // The late answer marks its own load and starts no other: the budget is long spent.
    await vi.waitFor(async () => expect((await db.query(`select 1 from ops.workflow_marker where kind = 'load_notice' and subject_id in (select id from ops.transfer where updated_at > $1)`, [new Date(START + day * 24 * HOUR - HOUR)])).rowCount).toBe(1));
    await new Promise((r) => setImmediate(r));
    expect(w.channel.calls).toBe(1);
    expect((await w.cycle()).notices).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(w.channel.sent).toHaveLength(2);
  });

  it('a left-behind sweep that fails later is caught, and counts nothing more', async () => {
    const time = new FakeTime();
    const errors: string[] = [];
    let fail!: (e: Error) => void;
    let hang = true;
    const query = (() => (hang ? new Promise((_r, reject) => (fail = reject)) : Promise.resolve({ rows: [], rowCount: 0 }))) as unknown as Database['query'];
    const step = new LoadNoticesStep({ db: { query, transaction: (f) => db.transaction(f) }, flags: { isOn: async () => true }, market: 'US', identity: {} as never, notify: () => ({ send: vi.fn() }), metrics: { providerError: (port) => void errors.push(port) }, time });
    const first = step.run(now);
    await new Promise((r) => setImmediate(r));
    time.advance(NOTICE_BUDGET_MS + NOTICE_GRACE_MS);
    expect(await first).toEqual({ unanswered: true });
    fail(new Error('late'));
    await new Promise((r) => setImmediate(r));
    expect(errors).toEqual(['notify']);
    hang = false;
    expect(await step.run(now)).toEqual(counts());
  });

  it('reads the notify binding when it runs, on every run', async () => {
    const w = await world();
    await w.load(true);
    expect((await w.cycle()).notices).toEqual(counts({ scanned: 1, sent: 1 }));
    const next = new Channel();
    w.built.registry.register('notify', `${PROVIDER}-next`, () => next as NotifyPort);
    w.built.registry.bind({ capability: 'notify', market: 'US', provider: `${PROVIDER}-next`, mode: 'sim' });
    await w.load(true);
    expect((await w.cycle()).notices).toEqual(counts({ scanned: 1, sent: 1 }));
    expect([w.channel.sent.length, next.sent.length]).toEqual([1, 1]);
  });

  it('with no notify binding nothing is resolved or built', async () => {
    const w = await world();
    await w.load(true);
    const bindingFor = w.built.registry.bindingFor.bind(w.built.registry);
    vi.spyOn(w.built.registry, 'bindingFor').mockImplementation((c, m) => (c === 'notify' ? undefined : bindingFor(c, m)));
    const resolve = vi.spyOn(w.built.registry, 'resolve');
    expect((await w.cycle()).notices).toEqual(counts());
    expect(resolve.mock.calls.filter(([c]) => c === 'notify')).toEqual([]);
    expect(w.channel.calls).toBe(0);
    expect(w.errors()).toEqual([]);
  });

  it('with wallet.enabled off nothing is resolved or built', async () => {
    const w = await world();
    await w.load(true);
    vi.spyOn(w.flags, 'isOn').mockResolvedValue(false);
    const bindingFor = vi.spyOn(w.built.registry, 'bindingFor');
    const resolve = vi.spyOn(w.built.registry, 'resolve');
    expect((await w.cycle()).notices).toEqual(counts());
    expect([...bindingFor.mock.calls, ...resolve.mock.calls].filter(([c]) => c === 'notify')).toEqual([]);
    expect(w.channel.calls).toBe(0);
  });

  it('a load sweep that throws gives the same error, and no notice step runs', async () => {
    const w = await world();
    const error = new Error('database down');
    vi.spyOn(LoadWorkflow.prototype, 'sweep').mockRejectedValue(error);
    const step = vi.spyOn(LoadNoticesStep.prototype, 'run');
    await expect(w.cycle()).rejects.toBe(error);
    expect(step).not.toHaveBeenCalled();
  });

  it('the real timer never keeps the process alive, and its cancel clears it', () => {
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const cancel = unrefTimer(60_000, () => undefined);
    const handle = set.mock.results[0]!.value as NodeJS.Timeout;
    expect(handle.hasRef()).toBe(false);
    cancel();
    expect(clear).toHaveBeenCalledWith(handle);
  });
});
