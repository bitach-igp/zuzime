// TST-NOT-001 the worker hosts the per-diem notice sweep (T-1224, REQ-NOT-001): a `market` job on the module's 5-minute cycle, the port
// resolved WHEN the job runs, off with `wallet.perDiem`. The sweep body is T-1223's; these tests cover the hosting: the table row, the
// lazy resolution, no vendor call with the flag off, one notice per row across runs, no overlap, and a failed run that does not stop the next.
// T-1646: it also hands the sweep `clearPushTokenIf`, so a token the push channel refused is cleared from the app's identity store.
// T-1647 part A: the job hands the sweep the notify port's `getDelivery`, so a push receipt is read through the registry's notify binding.
// T-1647 part B: a receipt read as failed clears the token in the app's identity store and sends the SMS through the same notify binding.
// T-1613: the job hands the sweep the identity store's `listDevices`, so a member with a registered push token is told by push (the real app's identity store).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '@zuz/api/app';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { ensureAccount, perDiemSource, ProjectionService } from '@zuz/api/ledger/projection';
import { linkRef } from '@zuz/api/ops/external-ref';
import { createRegistry } from '@zuz/api/registry';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { PERDIEM_ACCOUNT_REF } from '@zuz/api/wallet/member-accounts';
import { RECEIPT_DONE_KIND, RECEIPT_MARKER_KIND, RECEIPT_MIN_AGE_MS, type PerDiemNotify } from '@zuz/api/wallet/per-diem-notices';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountSimulator, type AdvanceableClock, type MemberAccountPort, type MemberAccountTransaction } from '@zuz/ports';
import { buildJobs, loadCatalogueConfig, pgRunLog } from '../jobs.ts';
import { noLock, Scheduler, type Job } from '../scheduler.ts';
import { PER_DIEM_NOTICES_CYCLE_MS, PerDiemNoticesJob } from './per-diem-notices-job.ts';

const T0 = '2026-12-07T09:00:00Z';
const NOW = new Date('2026-12-07T09:30:00Z');
const USD = (n: bigint) => money(n, 'USD');
const DEPS_PROVIDER = 'crowded-test';

class Bank extends MemberAccountSimulator {
  listCalls = 0;
  override async *transactions(input: { accountRef: string; from: string; to: string }): AsyncGenerator<MemberAccountTransaction> {
    this.listCalls += 1;
    yield* super.transactions(input);
  }
}

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

let phones = 0;
/** A market whose registry binds `member-account` to a counting simulator, with the flag as given; `factoryCalls` counts resolutions. */
async function market(o: { flag: boolean; bound?: boolean; projection?: boolean }) {
  const PROVIDER = `crowded-test-${++phones}`; // its own provider name, so no other test's accounts are listed
  const clock = fixedClock(T0) as AdvanceableClock;
  const bank = new Bank(clock);
  const built = createRegistry('sim', clock);
  const factoryCalls = { n: 0 };
  if (o.bound ?? true) {
    built.registry.register('member-account', PROVIDER, () => {
      factoryCalls.n += 1;
      return bank as MemberAccountPort;
    });
    built.registry.bind({ capability: 'member-account', market: 'IL', provider: PROVIDER, mode: 'sim' });
  }
  const flags = new StaticFlags(undefined, { 'wallet.perDiem': o.flag, 'notify.projectionNotices': o.projection ?? false });
  const app = createApp({ db, registry: built.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags });
  const jobs = buildJobs({ app, db, registry: built.registry, market: 'IL', clock: () => NOW, runs: pgRunLog(db), catalogue: loadCatalogueConfig() });
  const job = jobs.find((j) => j.name === 'per-diem-notices');
  const sms = built.simulators.simulators.notify;
  const homeRef = `h:chapjob${++phones}`;
  bank.fundHome(homeRef, USD(1_000_000n));
  /** An active enrolment with a phone and an open per-diem account under PROVIDER. */
  const student = async () => {
    const inst = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
    const party = uuidv7(NOW);
    const enrolment = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, inst, party]);
    const opened = await bank.openAccount({ subjectId: enrolment, homeRef, owner: { firstName: 'Test', lastName: 'Owner', email: `o${phones}@example.test`, mobile: `+1415555${String(3000 + ++phones)}` } }, `perdiem-account:${enrolment}`);
    if (opened.status === 'owner_rejected') throw new Error('unexpected');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
    const phone = `+97250${String(2000000 + phones)}`;
    await app.services.identity.createUser({ partyId: party, phone, status: 'active', roles: [], createdAt: T0 });
    return { enrolment, party, accountRef: opened.accountRef, phone };
  };
  /** Registers a device with a push token for the member, the way the app's identity store holds it (T-1257). */
  const device = async (partyId: string, token: string, lastSeenAt: string, deviceId = 'dev-1') => {
    await app.services.identity.upsertDevice({ partyId, deviceId, firstSeenAt: T0, lastSeenAt, pushToken: token });
  };
  /** The bank's rows posted into the projection as of 09:05, then the bank's listing counter reset (T-1447). */
  const ingest = async (s: { enrolment: string; accountRef: string }) => {
    const now = new Date('2026-12-07T09:05:00Z');
    const accountId = await ensureAccount(db, { kind: 'per_diem', subjectId: s.enrolment, accountRef: s.accountRef, provider: PROVIDER, currency: 'USD', market: 'IL', now });
    const svc = new ProjectionService({ db, flags: new StaticFlags(undefined, { 'ledger.projection': true, 'wallet.perDiem': true }), sources: { per_diem: perDiemSource(bank, PROVIDER) } });
    await svc.ingestWindow({ accountId, from: new Date('2026-12-07T08:00:00Z'), to: now, now });
    bank.listCalls = 0;
  };
  return { bank, app, job, jobs, sms, factoryCalls, student, device, ingest, registry: built.registry };
}

describe('the per-diem notices job in the table (T-1224)', () => {
  it('is a `market` job on the module\'s own 5-minute cycle', async () => {
    const m = await market({ flag: false });
    expect(PER_DIEM_NOTICES_CYCLE_MS).toBe(5 * 60_000);
    expect(m.job).toMatchObject({ name: 'per-diem-notices', scope: 'market', everyMs: PER_DIEM_NOTICES_CYCLE_MS });
  });

  it('a market with no per-diem binding runs, sends nothing and resolves nothing until asked, even with the flag on', async () => {
    const m = await market({ flag: true, bound: false });
    expect(m.registry.bindingFor('member-account', 'IL')).toBeUndefined();
    await expect(m.job!.run()).resolves.toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(m.sms.sent).toHaveLength(0);
  });

  it('with `wallet.perDiem` off it resolves no binding and makes no vendor call, however often it runs', async () => {
    const m = await market({ flag: false });
    const s = await m.student();
    m.bank.credit(s.accountRef, USD(500n));
    // The app may resolve the binding itself at boot; what counts is that the job's runs add nothing while the flag is off.
    const base = m.factoryCalls.n;
    const resolved = vi.spyOn(m.registry, 'resolve');
    for (let i = 0; i < 3; i++) await expect(m.job!.run()).resolves.toMatchObject({ scanned: 0, sent: 0 });
    expect(m.factoryCalls.n).toBe(base);
    expect(resolved).not.toHaveBeenCalledWith('notify', expect.anything());
    expect(resolved).not.toHaveBeenCalledWith('member-account', expect.anything());
    expect(m.bank.listCalls).toBe(0);
    expect(m.sms.sent).toHaveLength(0);
  });

  it('with the flag on and no notify binding it returns zeros and does not throw', async () => {
    const m = await market({ flag: true });
    const s = await m.student();
    m.bank.credit(s.accountRef, USD(500n));
    const real = m.registry.bindingFor.bind(m.registry);
    vi.spyOn(m.registry, 'bindingFor').mockImplementation((c, mk) => (c === 'notify' ? undefined : real(c, mk)));
    await expect(m.job!.run()).resolves.toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(m.sms.sent).toHaveLength(0);
  });
});

describe('with the flag on and the simulator bound (T-1224)', () => {
  it('sends each posted row\'s notice once across two runs, resolving the binding at run time', async () => {
    const m = await market({ flag: true });
    const s = await m.student();
    m.bank.credit(s.accountRef, USD(700n));
    m.bank.credit(s.accountRef, USD(900n));
    const base = m.factoryCalls.n;
    const first = await m.job!.run();
    expect(m.factoryCalls.n).toBeGreaterThan(base);
    expect(first).toEqual({ scanned: 2, sent: 2, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(await m.job!.run()).toMatchObject({ scanned: 2, sent: 0 });
    expect(m.sms.sent).toHaveLength(2);
    expect(m.sms.sent.map((n) => n.to)).toEqual([s.phone, s.phone]);
    expect(JSON.stringify(m.sms.sent)).not.toMatch(/Credit|Noa|d:chap/);
  });
});

describe('with `notify.projectionNotices` on (T-1447)', () => {
  it('notices each projected row once across two runs and resolves no member-account port and lists no bank', async () => {
    const m = await market({ flag: true, projection: true });
    const s = await m.student();
    m.bank.credit(s.accountRef, USD(700n));
    m.bank.credit(s.accountRef, USD(900n));
    await m.ingest(s);
    const base = m.factoryCalls.n;
    expect(await m.job!.run()).toEqual({ scanned: 2, sent: 2, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(await m.job!.run()).toMatchObject({ sent: 0 });
    expect(m.factoryCalls.n).toBe(base);
    expect(m.bank.listCalls).toBe(0);
    expect(m.sms.sent.map((n) => n.data['amount']).sort()).toEqual(['700', '900']);
    expect(JSON.stringify(m.sms.sent)).not.toMatch(/Credit|Noa|d:chap/);
  });

  it('with `wallet.perDiem` off it still resolves nothing and sends nothing', async () => {
    const m = await market({ flag: false, projection: true });
    const s = await m.student();
    m.bank.credit(s.accountRef, USD(500n));
    await m.ingest(s);
    const resolved = vi.spyOn(m.registry, 'resolve');
    await expect(m.job!.run()).resolves.toMatchObject({ scanned: 0, sent: 0 });
    expect(resolved).not.toHaveBeenCalledWith('member-account', expect.anything());
    expect(m.sms.sent).toHaveLength(0);
  });

  it('the job does not ask for a port at all', async () => {
    const job = new PerDiemNoticesJob({
      db,
      flags: new StaticFlags(undefined, { 'wallet.perDiem': true, 'notify.projectionNotices': true }),
      port: () => {
        throw new Error('resolved the port with the projection on');
      },
      provider: () => DEPS_PROVIDER,
      identity: { findUser: async () => undefined, listDevices: async () => [], clearPushTokenIf: async () => false },
      notify: () => ({ send: async () => ({ action: 'sent' }) }) as unknown as PerDiemNotify,
      clock: () => NOW,
    });
    await expect(job.run()).resolves.toMatchObject({ scanned: 0, sent: 0 });
  });
});

describe('the job hands the sweep the device list (T-1613)', () => {
  const TOKEN = 'ExponentPushToken[job-device]';

  it('a member with a registered push token is told by push, once across two runs, and gets no SMS', async () => {
    const m = await market({ flag: true });
    const s = await m.student();
    await m.device(s.party, TOKEN, '2026-12-07T08:00:00Z');
    m.bank.credit(s.accountRef, USD(700n));
    expect(await m.job!.run()).toEqual({ scanned: 1, sent: 1, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(await m.job!.run()).toMatchObject({ sent: 0 });
    expect(m.sms.sent.map((n) => [n.channel, n.to, n.data['amount']])).toEqual([['push', TOKEN, '700']]);
  });

  it('the same on the projection source, and a member with no token still gets the SMS', async () => {
    const m = await market({ flag: true, projection: true });
    const withToken = await m.student();
    const without = await m.student();
    await m.device(withToken.party, TOKEN, '2026-12-07T08:00:00Z');
    await m.device(without.party, 'ExponentPushToken[unused]', '2026-12-07T08:00:00Z', 'dev-2');
    await m.app.services.identity.setPushToken(without.party, 'dev-2', null); // a device row that holds no token (own device id: a shared one would clear the other member's token)
    m.bank.credit(withToken.accountRef, USD(700n));
    m.bank.credit(without.accountRef, USD(900n));
    await m.ingest(withToken);
    await m.ingest(without);
    expect(await m.job!.run()).toMatchObject({ scanned: 2, sent: 2, failed: 0, tokensCleared: 0 });
    expect(await m.job!.run()).toMatchObject({ sent: 0 });
    expect(m.sms.sent.map((n) => [n.channel, n.to, n.data['amount']]).sort()).toEqual([['push', TOKEN, '700'], ['sms', without.phone, '900']]);
  });
});

describe('the job hands the sweep the compare-and-clear for a refused token (T-1646)', () => {
  it('a token the push channel refuses (INVALID_RECIPIENT) is cleared from the identity store the app holds, and the member gets the SMS', async () => {
    const m = await market({ flag: true });
    const s = await m.student();
    const REFUSED = 'ExponentPushToken[job-refused]';
    const real = m.sms.send.bind(m.sms);
    // The simulator accepts any well-formed token; this one is answered the way the Expo adapter answers a ticket-time DeviceNotRegistered.
    vi.spyOn(m.sms, 'send').mockImplementation(async (n, key) => (n.channel === 'push' && n.to === REFUSED ? { messageId: 'msg-refused', channel: 'push', status: 'failed', failureCode: 'INVALID_RECIPIENT' } : real(n, key)));
    await m.device(s.party, REFUSED, '2026-12-07T08:00:00Z');
    m.bank.credit(s.accountRef, USD(700n));
    expect(await m.job!.run()).toEqual({ scanned: 1, sent: 1, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 1, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect((await m.app.services.identity.listDevices(s.party)).map((d) => d.pushToken)).toEqual([undefined]);
    expect(m.sms.sent.map((n) => [n.channel, n.to, n.data['amount']])).toEqual([['sms', s.phone, '700']]);
    m.bank.credit(s.accountRef, USD(900n));
    expect(await m.job!.run()).toMatchObject({ sent: 1, tokensCleared: 0 });
    expect(m.sms.sent.map((n) => [n.channel, n.data['amount']])).toEqual([['sms', '700'], ['sms', '900']]);
  });
});

describe('the job hands the sweep the receipt lookup (T-1647)', () => {
  it('a push the channel queued is read back through the notify binding\'s getDelivery once it is old enough, and a receipt that is ok is answered with the done marker', async () => {
    const m = await market({ flag: true });
    const s = await m.student();
    const TOKEN = 'ExponentPushToken[job-receipt]';
    const real = m.sms.send.bind(m.sms);
    // The simulator answers a push `sent`; an Expo ticket is `queued` and its receipt comes later.
    vi.spyOn(m.sms, 'send').mockImplementation(async (n, key) => {
      const d = await real(n, key);
      return n.channel === 'push' ? { ...d, status: 'queued' } : d;
    });
    const lookups: string[] = [];
    vi.spyOn(m.sms, 'getDelivery').mockImplementation(async (messageId) => {
      lookups.push(messageId);
      return { messageId, channel: 'push', status: 'sent' };
    });
    await m.device(s.party, TOKEN, '2026-12-07T08:00:00Z');
    m.bank.credit(s.accountRef, USD(700n));
    expect(await m.job!.run()).toMatchObject({ scanned: 1, sent: 1, failed: 0, receiptExpired: 0 });
    const pushed = m.sms.sent.filter((n) => n.channel === 'push');
    expect(pushed).toHaveLength(1);
    expect(lookups).toEqual([]); // the receipt is not asked for in the run that sent the push
    const mark = async () => Number((await db.query<{ n: string }>(`select count(*) n from ops.workflow_marker where kind = $1 and subject_id in (select subject_id from ops.workflow_marker where kind = $2 and value like $3)`, [RECEIPT_DONE_KIND, RECEIPT_MARKER_KIND, `%"partyId":"${s.party}"%`])).rows[0]!.n);
    expect(await mark()).toBe(0);
    // The markers carry the database's clock: move this member's receipt to the job clock's NOW minus the minimum age.
    await db.query(`update ops.workflow_marker set created_at = $1 where kind = $2 and value like $3`, [new Date(NOW.getTime() - RECEIPT_MIN_AGE_MS), RECEIPT_MARKER_KIND, `%"partyId":"${s.party}"%`]);
    await m.job!.run();
    expect(lookups).toEqual([pushed[0]!.messageId]);
    expect(await mark()).toBe(1);
    await m.job!.run();
    expect(lookups).toHaveLength(1);
    expect(m.sms.sent.filter((n) => n.channel === 'sms')).toHaveLength(0);
  });
});

describe('the job turns a failed receipt into the SMS and the token clear (T-1647 part B)', () => {
  it('a push the channel queued whose receipt reads DeviceNotRegistered: the app\'s identity store loses that token, the member gets one SMS, and a second run sends nothing', async () => {
    const m = await market({ flag: true });
    const s = await m.student();
    const TOKEN = 'ExponentPushToken[job-receipt-failed]';
    const real = m.sms.send.bind(m.sms);
    vi.spyOn(m.sms, 'send').mockImplementation(async (n, key) => {
      const d = await real(n, key);
      return n.channel === 'push' ? { ...d, status: 'queued' } : d;
    });
    vi.spyOn(m.sms, 'getDelivery').mockImplementation(async (messageId) => ({ messageId, channel: 'push', status: 'failed', failureCode: 'INVALID_RECIPIENT' }));
    await m.device(s.party, TOKEN, '2026-12-07T08:00:00Z');
    m.bank.credit(s.accountRef, USD(700n));
    expect(await m.job!.run()).toMatchObject({ scanned: 1, sent: 1, tokensCleared: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(m.sms.sent.filter((n) => n.channel === 'sms')).toHaveLength(0);
    await db.query(`update ops.workflow_marker set created_at = $1 where kind = $2 and value like $3`, [new Date(NOW.getTime() - RECEIPT_MIN_AGE_MS), RECEIPT_MARKER_KIND, `%"partyId":"${s.party}"%`]);
    expect(await m.job!.run()).toMatchObject({ scanned: 1, sent: 0, failed: 0, tokensCleared: 1, receiptFallbacks: 1 });
    expect((await m.app.services.identity.listDevices(s.party)).map((d) => d.pushToken)).toEqual([undefined]);
    expect(m.sms.sent.filter((n) => n.channel === 'sms').map((n) => [n.to, n.data['amount'], n.data['currency']])).toEqual([[s.phone, '700', 'USD']]);
    expect(await m.job!.run()).toMatchObject({ tokensCleared: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(m.sms.sent.filter((n) => n.channel === 'sms')).toHaveLength(1);
  });
});

describe('PerDiemNoticesJob (T-1224)', () => {
  const flagsOn = new StaticFlags(undefined, { 'wallet.perDiem': true });
  const noNotify = { send: async () => ({ action: 'sent' }) } as unknown as PerDiemNotify;
  const deps = (port: () => MemberAccountPort | undefined) => ({ db, flags: flagsOn, port, provider: () => DEPS_PROVIDER, identity: { findUser: async () => undefined, listDevices: async () => [], clearPushTokenIf: async () => false }, notify: () => noNotify, clock: () => NOW });

  it('never overlaps itself: a call while a run is going is skipped, and the next call after it ends runs', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => (release = r));
    let resolved = 0;
    const job = new PerDiemNoticesJob({
      ...deps(() => undefined),
      flags: { isOn: async () => { resolved += 1; await gate; return false; } } as never,
    });
    const first = job.run();
    await Promise.resolve();
    await expect(job.run()).resolves.toEqual({ skipped: 'running' });
    expect(resolved).toBe(1);
    release!();
    await expect(first).resolves.toMatchObject({ scanned: 0 });
    release!();
    await expect(job.run()).resolves.toMatchObject({ scanned: 0 });
    expect(resolved).toBe(2);
  });

  it('a run that throws frees the job for the next run', async () => {
    let n = 0;
    const job = new PerDiemNoticesJob(deps(() => {
      n += 1;
      if (n === 1) throw new Error('binding exploded for +972501234567 and d:chap1:acct1');
      return undefined;
    }));
    await expect(job.run()).rejects.toThrow();
    await expect(job.run()).resolves.toMatchObject({ scanned: 0, sent: 0 });
  });

  // Type-level guard: the job's notify type has `send` and no `flush`, so a call to flush stops compiling (checked by `pnpm typecheck`).
  it('is handed `send` only: its notify type has no flush', () => {
    const d = deps(() => undefined);
    // @ts-expect-error flush is not on PerDiemNotify
    const f: unknown = d.notify()?.flush;
    expect(f).toBeUndefined();
  });

  it('builds a fresh notify service per run, after the flag and the port, so nothing deferred persists between runs', async () => {
    const made: object[] = [];
    const job = new PerDiemNoticesJob({ ...deps(() => new Bank(fixedClock(T0) as AdvanceableClock) as MemberAccountPort), notify: () => { const n: PerDiemNotify = { send: noNotify.send, getDelivery: noNotify.getDelivery }; made.push(n); return n; } });
    await job.run();
    await job.run();
    expect(made).toHaveLength(2);
    expect(made[0]).not.toBe(made[1]);
    const off = new PerDiemNoticesJob({ ...deps(() => undefined), flags: new StaticFlags(undefined, { 'wallet.perDiem': false }), notify: () => { throw new Error('resolved notify with the flag off'); } });
    await expect(off.run()).resolves.toMatchObject({ scanned: 0 });
  });

  it('with no notify binding it returns zeros without throwing', async () => {
    const job = new PerDiemNoticesJob({ ...deps(() => new Bank(fixedClock(T0) as AdvanceableClock) as MemberAccountPort), notify: () => undefined });
    await expect(job.run()).resolves.toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
  });
});

describe('under the scheduler (T-1224)', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  it('a sweep that throws is logged without a ref or phone, and the next run still goes', async () => {
    let n = 0;
    const job = new PerDiemNoticesJob({
      db,
      flags: new StaticFlags(undefined, { 'wallet.perDiem': true }),
      port: () => {
        n += 1;
        if (n === 1) throw Object.assign(new Error('failed for +972501234567 on d:chap1:acct1'), { code: 'PROVIDER_UNAVAILABLE' });
        return undefined;
      },
      provider: () => DEPS_PROVIDER,
      identity: { findUser: async () => undefined, listDevices: async () => [], clearPushTokenIf: async () => false },
      notify: () => ({ send: async () => ({ action: 'sent' }) }) as unknown as PerDiemNotify,
    });
    const table: Job = { name: 'per-diem-notices', scope: 'market', everyMs: PER_DIEM_NOTICES_CYCLE_MS, run: () => job.run() };
    const lines: string[] = [];
    const s = new Scheduler([table], noLock, (event, fields) => lines.push(`${event} ${JSON.stringify(fields)}`));
    s.start();
    await vi.advanceTimersByTimeAsync(PER_DIEM_NOTICES_CYCLE_MS);
    await s.stop();
    expect(n).toBe(2);
    expect(lines[0]).toMatch(/^job_failed /);
    expect(lines.join('\n')).not.toMatch(/\+972|d:chap|acct1/);
    expect(lines[1]).toMatch(/^job_ran /);
  });
});
