// TST-NOT-001 PerDiemNotices (T-1223, REQ-NOT-001, REQ-CRD-005): one money notice per posted row of a per-diem account, never two, behind
// `wallet.perDiem`. Over the MemberAccountSimulator, the NotifySimulator behind a real NotifyService and the Postgres preference store, in PGlite.
// Each test uses its own provider name, so the sweeps of different tests never see each other's accounts.
// T-1447: with `notify.projectionNotices` on the same sweep reads `ledger.projection_entry` rows (ingested by ProjectionService from the same simulator) instead of the bank listing.
// T-1646: push token hygiene at send time (H1 to H5): an age limit for the device, a refused token cleared by compare-and-clear.
// T-1613: a notice goes by push when the member has a push token, by SMS when none is registered or the push comes back `failed` (N1 to N5, on both sources).
// T-1647 part A: a push the channel accepted as `queued` leaves a receipt marker; the sweep reads the receipt after a minimum age and writes the done marker for `ok`,
// the failed marker for a failure, and gives up on a receipt that stays pending past the maximum age (R2, R3, R6, R8's try-marker half).
// T-1647 part B: a receipt read as failed is an SMS owed (R1, R3b, R4, R4b, R5, R7, R8): the token a refused receipt names is cleared when the device row still holds it, the SMS
// goes once under the notice's SMS key, and only the markers (never an in-process cache) keep a second run from sending again.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { ExpoPushNotifyAdapter } from '@zuz/adapters';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountError, MemberAccountSimulator, NotifyError, NotifyService, NotifySimulator, type AdvanceableClock, type Delivery, type MemberAccountPort, type MemberAccountTransaction, type Notification, type NotifyPort } from '@zuz/ports';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import type { Database } from '../db.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { ensureAccount, perDiemSource, ProjectionService } from '../ledger/projection.ts';
import { linkRef } from '../ops/external-ref.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import {
  CREDIT_TEMPLATE,
  DEBIT_TEMPLATE,
  entryNoticeHash,
  FALLBACK_TRIES_RECORDED,
  noticeHash,
  noticeKey,
  noticeSubjectId,
  NOTICE_MARKER_KIND,
  PerDiemNotices,
  PUSH_DEVICE_MAX_AGE_DAYS,
  RECEIPT_DONE_KIND,
  RECEIPT_FAILED_KIND,
  RECEIPT_MARKER_KIND,
  RECEIPT_MAX_AGE_MS,
  RECEIPT_MIN_AGE_MS,
  RECEIPT_TRY_KIND,
  type PerDiemNoticesDeps,
  type PerDiemNotify,
} from './per-diem-notices.ts';

const T0 = '2026-12-07T09:00:00Z';
const NOW = new Date('2026-12-07T09:30:00Z');
/** When the projection recorded a row by default: 25 minutes before NOW; nothing in the sweep depends on that age. */
const RECORDED = new Date('2026-12-07T09:05:00Z');
const USD = (n: bigint) => money(n, 'USD');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

class Bank extends MemberAccountSimulator {
  listCalls = 0;
  unavailable = new Set<string>();
  failWith: Error | undefined;
  /** Lists nothing (a bank that does not show a row the projection holds). */
  silent = false;
  override async *transactions(input: { accountRef: string; from: string; to: string }): AsyncGenerator<MemberAccountTransaction> {
    this.listCalls += 1;
    if (this.silent) return;
    if (this.unavailable.has(input.accountRef)) throw this.failWith ?? new MemberAccountError('PROVIDER_UNAVAILABLE', 'The bank is unavailable');
    yield* super.transactions(input);
  }
}

class FlakySms extends NotifySimulator {
  failNext = 0;
  failedDeliveries = 0;
  /** Amounts, as the text tells them, whose sends always throw: a poison row. */
  poison = new Set<string>();
  /** Every call to send, including a repeat of a key the simulator would answer from memory. */
  attempts = 0;
  /** While on, a push is answered `failed` (the answer is cached by key, as an adapter's key store does, whatever the channel of the repeat). */
  failPush = false;
  /** The failure code of a failed push (T-1646): `INVALID_RECIPIENT` is what the Expo adapter reports for a token the ticket refused. */
  pushFailureCode: NonNullable<Delivery['failureCode']> = 'INVALID_RECIPIENT';
  /** Runs inside a push send, before the answer: a test changes the device row here, as a registration racing the sweep would. */
  duringPush: (() => Promise<void>) | undefined;
  /** Runs inside an SMS send, before the answer: a test holds a run here so that an overlapping run meets it mid-send (T-1647 R8). */
  duringSms: (() => Promise<void>) | undefined;
  /** The key of every SMS send, in order (T-1647: the fallback goes under the notice's own key). */
  smsKeys: string[] = [];
  /** While on, an accepted push is answered `queued`, as an Expo ticket is, and `receipt` is what `getDelivery` then says (T-1647). Off: the simulator's own `sent`. */
  queuePush = false;
  /** The receipt of every queued push: `pending` is still `queued`; `DeviceNotRegistered` and `MessageRateExceeded` are what the Expo adapter maps to `INVALID_RECIPIENT` and `PROVIDER_UNAVAILABLE`; `throws` is a receipt lookup that fails. */
  receipt: 'pending' | 'ok' | 'DeviceNotRegistered' | 'MessageRateExceeded' | 'throws' = 'pending';
  /** The message id of every `getDelivery` call. */
  receiptReads: string[] = [];
  private readonly failedPushes = new Map<string, Delivery>();
  override async send(n: Notification, key: string): Promise<Delivery> {
    this.attempts += 1;
    const cached = this.failedPushes.get(key);
    if (cached) return cached;
    if (n.channel === 'push') await this.duringPush?.();
    if (n.channel === 'sms') {
      this.smsKeys.push(key);
      await this.duringSms?.();
    }
    if (n.channel === 'push' && this.failPush) {
      const failed: Delivery = { messageId: `msg-push-failed-${this.failedPushes.size}`, channel: 'push', status: 'failed', failureCode: this.pushFailureCode };
      this.failedPushes.set(key, failed);
      return failed;
    }
    if (n.channel === 'sms' && this.poison.has(n.data['amount'] as string)) throw new NotifyError('PROVIDER_UNAVAILABLE', 'Simulated poison row');
    if (this.failedDeliveries > 0) {
      this.failedDeliveries -= 1;
      return { messageId: 'msg-failed', channel: n.channel, status: 'failed', failureCode: 'RATE_LIMITED' };
    }
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new NotifyError('PROVIDER_UNAVAILABLE', 'Simulated channel outage');
    }
    const d = await super.send(n, key);
    return n.channel === 'push' && this.queuePush ? { ...d, status: 'queued' } : d;
  }
  override async getDelivery(messageId: string): Promise<Delivery> {
    this.receiptReads.push(messageId);
    if (!this.queuePush) return super.getDelivery(messageId);
    if (this.receipt === 'throws') throw new NotifyError('PROVIDER_UNAVAILABLE', 'Simulated receipt outage');
    if (this.receipt === 'pending') return { messageId, channel: 'push', status: 'queued' };
    if (this.receipt === 'ok') return { messageId, channel: 'push', status: 'sent' };
    return { messageId, channel: 'push', status: 'failed', failureCode: this.receipt === 'DeviceNotRegistered' ? 'INVALID_RECIPIENT' : 'PROVIDER_UNAVAILABLE' };
  }
}

/** The sweep's notify dependency over a real NotifyService (the gate) and the port behind it (the receipts), the shape the worker job hands it. */
const notifierOf = (service: NotifyService, port: NotifyPort): PerDiemNotify => ({ send: (partyId, n, key) => service.send(partyId, n, key), getDelivery: (id) => port.getDelivery(id) });

let seq = 0;
let phones = 0;
const world = (o: { flag?: boolean; lookbackMs?: number; notifyAt?: () => Date; projection?: boolean; entryPage?: number } = {}) => {
  const provider = `bank${++seq}`;
  const clock = fixedClock(T0) as AdvanceableClock;
  const bank = new Bank(clock);
  const sms = new FlakySms();
  /** The real in-memory identity store: the sweep's `clearPushTokenIf` is the repository's own (T-1646), so a clear by device would show. */
  const identity = new InMemoryIdentityRepository();
  const notify = new NotifyService(sms, new PostgresPreferenceStore(db), o.notifyAt ?? (() => NOW));
  const sweeper = (port: MemberAccountPort | 'none' = bank, projection: boolean = o.projection ?? false, database: Database = db, notifier: PerDiemNotify = notifierOf(notify, sms), ids: PerDiemNoticesDeps['identity'] = identity) =>
    new PerDiemNotices({
      db: database,
      flags: new StaticFlags(undefined, { 'wallet.perDiem': o.flag ?? true, 'notify.projectionNotices': projection }),
      port: port === 'none' ? undefined : port,
      provider,
      identity: ids,
      notify: notifier,
      ...(o.lookbackMs ? { lookbackMs: o.lookbackMs } : {}),
      ...(o.entryPage ? { entryPage: o.entryPage } : {}),
    });
  const homeRef = `h:chap${seq}`;
  bank.fundHome(homeRef, USD(1_000_000n));
  /** An enrolment with an open per-diem account linked under this world's provider. */
  const student = async (s: { status?: string; phone?: string | null; devices?: { token?: string; lastSeenAt: string }[] } = {}) => {
    const inst = uuidv7(NOW);
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
    const party = uuidv7(NOW);
    const enrolment = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, $4)`, [enrolment, inst, party, s.status ?? 'active']);
    const opened = await bank.openAccount(
      { subjectId: enrolment, homeRef, owner: { firstName: 'Test', lastName: 'Owner', email: `o${seq}-${phones}@example.test`, mobile: `+1415555${String(2000 + ++phones)}` } },
      `perdiem-account:${enrolment}`,
    );
    if (opened.status === 'owner_rejected') throw new Error('unexpected');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider, externalId: opened.accountRef });
    const phone = s.phone === null ? undefined : (s.phone ?? `+97250${String(1000000 + phones)}`);
    if (phone) await identity.createUser({ partyId: party, phone, status: 'active', roles: [], createdAt: T0 });
    for (const [i, d] of (s.devices ?? []).entries()) await identity.upsertDevice({ partyId: party, deviceId: `dev-${i}`, firstSeenAt: T0, lastSeenAt: d.lastSeenAt, ...(d.token ? { pushToken: d.token } : {}) });
    return { enrolment, party, accountRef: opened.accountRef, phone };
  };
  /** Posts the bank's rows into the projection as of `now` (their recorded_at), the way the backfill and the hint do; the bank's listing counter is then reset. */
  const ingest = async (s: { enrolment: string; accountRef: string }, now: Date = RECORDED) => {
    const accountId = await ensureAccount(db, { kind: 'per_diem', subjectId: s.enrolment, accountRef: s.accountRef, provider, currency: 'USD', market: 'IL', now });
    bank.silent = false;
    const projection = new ProjectionService({ db, flags: new StaticFlags(undefined, { 'ledger.projection': true, 'wallet.perDiem': true }), sources: { per_diem: perDiemSource(bank, provider) } });
    await projection.ingestWindow({ accountId, from: new Date('2026-12-07T08:00:00Z'), to: now, now });
    bank.listCalls = 0;
    bank.silent = o.projection ?? false; // in projection mode the bank shows nothing to a sweep: only the projection can produce a notice
    return accountId;
  };
  /** A second sweep instance sharing only the database: its own NotifyService and its own adapter object (T-1647 R8). */
  const independent = () => {
    const sms2 = new FlakySms();
    return { sms2, sweeper: (database: Database = db) => sweeper(bank, o.projection ?? false, database, notifierOf(new NotifyService(sms2, new PostgresPreferenceStore(db), o.notifyAt ?? (() => NOW)), sms2)) };
  };
  return { provider, clock, bank, sms, homeRef, sweeper, student, ingest, identity, independent };
};

const count = async (sql: string) => Number((await db.query<{ n: string }>(sql)).rows[0]!.n);

describe('PerDiemNotices (T-1223)', () => {
  it('flag off, and no port, make NO vendor call and send nothing', async () => {
    const off = world({ flag: false });
    const s = await off.student();
    off.bank.credit(s.accountRef, USD(500n));
    expect(await off.sweeper().sweep(NOW)).toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(off.bank.listCalls).toBe(0);
    expect(off.sms.sent).toHaveLength(0);

    const on = world();
    const t = await on.student();
    on.bank.credit(t.accountRef, USD(500n));
    expect(await on.sweeper('none').sweep(NOW)).toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(on.bank.listCalls).toBe(0);
    expect(on.sms.sent).toHaveLength(0);
  });

  it('a debit and a credit each send ONE notice with the right template, amount and currency, and no memo', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(2500n));
    const mv = await w.bank.move({ fromRef: s.accountRef, toRef: w.homeRef, amount: USD(1234n), memo: 'Dinner with Dana Cohen' }, 'move-key-0001');
    expect(mv.status).toBe('sent');
    const r = await w.sweeper().sweep(NOW);
    expect(r).toEqual({ scanned: 2, sent: 2, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(w.sms.sent).toHaveLength(2);
    const credit = w.sms.sent.find((n) => n.template === CREDIT_TEMPLATE)!;
    const debit = w.sms.sent.find((n) => n.template === DEBIT_TEMPLATE)!;
    expect(credit).toMatchObject({ channel: 'sms', to: s.phone, locale: 'en', category: 'money', data: { amount: '$25.00' } });
    expect(debit).toMatchObject({ channel: 'sms', to: s.phone, locale: 'en', category: 'money', data: { amount: '$12.34' } });
    expect(JSON.stringify(w.sms.sent)).not.toMatch(/Dana|Dinner|Credit|d:chap|Noa/);
  });

  // T-1686: the text of a leg we sent is its workflow key, which can end in a party id; no notice, SMS or push, carries it, from either source.
  it('a row whose bank text is a workflow key ending in a party id sends the same notice as any row: amount and currency only', async () => {
    const w = world();
    const s = await w.student();
    const key = `allowance-run:${'r'.repeat(44)}:${s.party}`;
    const memo = `pd-${createHash('sha256').update(key).digest('hex').slice(0, 20)}:${s.party}`; // the shape legMemo gives a key over 80 characters
    w.bank.credit(s.accountRef, USD(2500n));
    await w.bank.move({ fromRef: s.accountRef, toRef: w.homeRef, amount: USD(1234n), memo }, 'move-key-1686');
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 2, sent: 2, failed: 0 });
    expect(w.sms.sent.map((n) => [n.template, n.data]).sort()).toEqual([[CREDIT_TEMPLATE, { amount: '$25.00' }], [DEBIT_TEMPLATE, { amount: '$12.34' }]].sort());
    for (const secret of [memo, key, s.party, 'allowance-run', 'pd-']) expect(JSON.stringify(w.sms.sent), secret).not.toContain(secret);
  });

  it('a second sweep sends nothing new', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(700n));
    expect((await w.sweeper().sweep(NOW)).sent).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0 });
    expect(w.sms.sent).toHaveLength(1);
  });

  // Passes because both sweepers share ONE NotifySimulator (one in-memory key store); see the card's Review notes.
  it('two sweeps racing over the same rows send each notice once (the claim decides)', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    w.bank.credit(s.accountRef, USD(200n));
    const [a, b] = await Promise.all([w.sweeper().sweep(NOW), w.sweeper().sweep(NOW)]);
    expect(w.sms.sent).toHaveLength(2);
    expect(a.sent + b.sent).toBe(2);
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${s.enrolment}'`)).toBe(2);
  });

  it('a row older than the lookback is not read', async () => {
    const w = world({ lookbackMs: 60 * 60_000 });
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n)); // posted at T0
    const later = new Date(NOW.getTime() + 2 * 3_600_000);
    expect(await w.sweeper().sweep(later)).toMatchObject({ scanned: 0, sent: 0 });
    expect(w.sms.sent).toHaveLength(0);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1 });
  });

  it('a member who opted out of money gets nothing and the row is marked (suppressed is an answer)', async () => {
    const w = world();
    const s = await w.student();
    await new PostgresPreferenceStore(db).set(s.party, { optOut: ['money'] }, NOW);
    w.bank.credit(s.accountRef, USD(100n));
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0, failed: 0 });
    expect(w.sms.sent).toHaveLength(0);
    const h = noticeHash(w.provider, (await collect(w.bank, s.accountRef))[0]!.transactionRef);
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and claim = '${h}'`)).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
  });

  it('quiet hours defer through NotifyService: the row is left UNMARKED and a sweep after quiet hours sends it once', async () => {
    let at = new Date('2026-12-07T21:30:00Z'); // 23:30 in Asia/Jerusalem
    const w = world({ notifyAt: () => at });
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0, deferred: 1, failed: 0 });
    expect(w.sms.sent).toHaveLength(0);
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${s.enrolment}'`)).toBe(0);
    at = new Date('2026-12-08T06:00:00Z'); // 08:00, quiet hours over
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1, deferred: 0 });
    expect(w.sms.sent).toHaveLength(1);
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${s.enrolment}'`)).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, deferred: 0 });
  });

  it('a notify failure leaves the row for the next sweep, which sends it once', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    w.sms.failNext = 1;
    expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 1, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 1, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(w.sms.sent).toHaveLength(0);
    const after = new Date(NOW.getTime() + 5 * 60_000);
    expect(await w.sweeper().sweep(after)).toMatchObject({ sent: 1, failed: 0 });
    expect(await w.sweeper().sweep(after)).toMatchObject({ sent: 0 });
    expect(w.sms.sent).toHaveLength(1);
  });

  it('a delivery the channel reports failed is permanent: counted as failed, marked, never retried', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    w.sms.failedDeliveries = 1;
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, failed: 1 });
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${s.enrolment}'`)).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, failed: 0 });
    expect(w.sms.sent).toHaveLength(0);
  });

  it('one account answering PROVIDER_UNAVAILABLE does not stop the others', async () => {
    const w = world();
    const a = await w.student();
    const b = await w.student();
    w.bank.credit(a.accountRef, USD(100n));
    w.bank.credit(b.accountRef, USD(200n));
    w.bank.unavailable.add(a.accountRef);
    expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 1, sent: 1, unavailable: 1, unavailableCodes: { PROVIDER_UNAVAILABLE: 1 }, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(w.sms.sent.map((n) => n.to)).toEqual([b.phone]);
    w.bank.unavailable.clear();
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1 });
    expect(w.sms.sent.map((n) => n.to)).toEqual([b.phone, a.phone]);
  });

  it('a listing error with no code is counted as UNKNOWN, never by message', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    w.bank.unavailable.add(s.accountRef);
    w.bank.failWith = new Error('secret ref d:chap1:123');
    const r = await w.sweeper().sweep(NOW);
    expect(r.unavailableCodes).toEqual({ UNKNOWN: 1 });
    expect(JSON.stringify(r)).not.toContain('secret');
  });

  it('an enrolment that is removed (or has no party) gets nothing', async () => {
    const w = world();
    const gone = await w.student({ status: 'removed' });
    w.bank.credit(gone.accountRef, USD(100n));
    expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(w.bank.listCalls).toBe(0);
    expect(w.sms.sent).toHaveLength(0);
  });

  it('a member with no phone is skipped and marked, and not retried', async () => {
    const w = world();
    const s = await w.student({ phone: null });
    w.bank.credit(s.accountRef, USD(100n));
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0, failed: 0 });
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${s.enrolment}'`)).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
    expect(w.sms.sent).toHaveLength(0);
  });

  it('a marker holds the hash and the enrolment id, never a phone, name or vendor ref', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    await w.sweeper().sweep(NOW);
    const row = (await collect(w.bank, s.accountRef))[0]!;
    const h = noticeHash(w.provider, row.transactionRef);
    const m = (await db.query<{ subject_id: string; value: string; claim: string }>(`select subject_id, value, claim from ops.workflow_marker where kind = $1 and claim = $2`, [NOTICE_MARKER_KIND, h])).rows;
    expect(m).toEqual([{ subject_id: noticeSubjectId(h), value: s.enrolment, claim: h }]);
    expect(noticeSubjectId(h)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(JSON.stringify(m)).not.toContain(s.phone!);
    expect(JSON.stringify(m)).not.toContain(row.transactionRef);
    expect(noticeKey(h)).toBe(`perdiem-txn:${h}`);
  });

  it('writes no journal row and no ops.transfer row', async () => {
    const journals = await count('select count(*) n from ledger.journal');
    const transfers = await count('select count(*) n from ops.transfer');
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    await w.sweeper().sweep(NOW);
    expect(await count('select count(*) n from ledger.journal')).toBe(journals);
    expect(await count('select count(*) n from ops.transfer')).toBe(transfers);
  });
});

describe('PerDiemNotices from the projection (T-1447)', () => {
  const markers = (enrolment: string) => count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${enrolment}'`);

  it('a projected row produces one notice, with no bank listing, no memo, no journal and no transfer', async () => {
    const journals = await count('select count(*) n from ledger.journal');
    const transfers = await count('select count(*) n from ops.transfer');
    const w = world({ projection: true });
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(2500n));
    await w.bank.move({ fromRef: s.accountRef, toRef: w.homeRef, amount: USD(1234n), memo: 'Dinner with Dana Cohen' }, 'move-key-1447');
    await w.ingest(s);
    expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 2, sent: 2, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(w.bank.listCalls).toBe(0);
    expect(w.sms.sent.find((n) => n.template === CREDIT_TEMPLATE)).toMatchObject({ channel: 'sms', to: s.phone, locale: 'en', category: 'money', data: { amount: '$25.00' } });
    expect(w.sms.sent.find((n) => n.template === DEBIT_TEMPLATE)).toMatchObject({ channel: 'sms', to: s.phone, locale: 'en', category: 'money', data: { amount: '$12.34' } });
    expect(w.sms.sent).toHaveLength(2);
    expect(JSON.stringify(w.sms.sent)).not.toMatch(/Dana|Dinner|Credit|d:chap|Noa/);
    expect(await markers(s.enrolment)).toBe(4); // per entry: its own marker and the bank-path claim (see the switch test)
    expect(await count('select count(*) n from ledger.journal')).toBe(journals);
    expect(await count('select count(*) n from ops.transfer')).toBe(transfers);
  });

  it('a projected row whose bank text is a workflow key ending in a party id sends amount and currency only (T-1686)', async () => {
    const w = world({ projection: true });
    const s = await w.student();
    const memo = `pd-${createHash('sha256').update(s.party).digest('hex').slice(0, 20)}:${s.party}`;
    w.bank.credit(s.accountRef, USD(2500n));
    await w.bank.move({ fromRef: s.accountRef, toRef: w.homeRef, amount: USD(1234n), memo }, 'move-key-16861');
    await w.ingest(s);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 2, sent: 2, failed: 0 });
    expect(w.sms.sent.map((n) => n.data).sort((a, b) => String(a['amount']).localeCompare(String(b['amount'])))).toEqual([{ amount: '$12.34' }, { amount: '$25.00' }]);
    for (const secret of [memo, s.party, 'pd-']) expect(JSON.stringify(w.sms.sent), secret).not.toContain(secret);
  });

  it('the same row re-listed produces none, and a row listed later produces exactly one', async () => {
    const w = world({ projection: true });
    const s = await w.student();
    const soonAfter = new Date('2026-12-07T09:08:00Z'); // soon after the row was recorded: nothing about the sweep depends on that age
    w.bank.credit(s.accountRef, USD(700n));
    await w.ingest(s);
    expect((await w.sweeper().sweep(soonAfter)).sent).toBe(1);
    await w.ingest(s, new Date('2026-12-07T09:06:00Z')); // the bank is listed again: the row is already posted
    expect(await count(`select count(*) n from ops.external_ref where entity_type = 'projection_entry' and provider = '${w.provider}'`)).toBe(1); // one entry, listed twice
    expect(await w.sweeper().sweep(soonAfter)).toMatchObject({ scanned: 0, sent: 0, failed: 0 });
    expect(w.sms.attempts).toBe(1); // not even tried a second time
    w.bank.credit(s.accountRef, USD(900n));
    await w.ingest(s, new Date('2026-12-07T09:07:00Z'));
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1 });
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
    expect(w.sms.attempts).toBe(2);
    expect(w.sms.sent.map((n) => n.data.amount)).toEqual(['$7.00', '$9.00']);
  });

  it('flag off keeps today\'s path byte for byte: the bank listing, the bank-path claim, and the projection ignored', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(700n));
    await w.ingest(s);
    expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 1, sent: 1, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(w.bank.listCalls).toBe(1);
    const row = (await collect(w.bank, s.accountRef))[0]!;
    expect(await count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and claim = '${noticeHash(w.provider, row.transactionRef)}'`)).toBe(1);
    expect(await markers(s.enrolment)).toBe(1);

    const p = world(); // a projection row the (empty) bank does not list: flag off reads the bank only
    const t = await p.student();
    p.bank.credit(t.accountRef, USD(300n));
    await p.ingest(t);
    p.bank.silent = true;
    expect(await p.sweeper().sweep(NOW)).toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(p.sms.sent).toHaveLength(0);
  });

  it('flag on needs no member-account port: a market with no binding still notices from the projection', async () => {
    const w = world({ projection: true });
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(700n));
    await w.ingest(s);
    expect(await w.sweeper('none').sweep(NOW)).toMatchObject({ scanned: 1, sent: 1 });
    expect(w.bank.listCalls).toBe(0);
    const off = world({ projection: true, flag: false }); // wallet.perDiem still gates everything
    const t = await off.student();
    off.bank.credit(t.accountRef, USD(700n));
    await off.ingest(t);
    expect(await off.sweeper('none').sweep(NOW)).toEqual({ scanned: 0, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
    expect(off.sms.sent).toHaveLength(0);
  });

  it('switching the source never tells a member twice about a row, in either direction', async () => {
    const up = world();
    const a = await up.student();
    up.bank.credit(a.accountRef, USD(700n));
    await up.ingest(a);
    expect(await up.sweeper(up.bank, false).sweep(NOW)).toMatchObject({ sent: 1 }); // told by the bank path
    up.bank.silent = true;
    expect(await up.sweeper(up.bank, true).sweep(NOW)).toMatchObject({ scanned: 0, sent: 0 }); // flag turned on: the projection holds the same row, already claimed by the bank path
    expect(up.sms.sent).toHaveLength(1);
    expect(up.sms.attempts).toBe(1);

    const down = world({ projection: true });
    const b = await down.student();
    down.bank.credit(b.accountRef, USD(800n));
    await down.ingest(b);
    expect(await down.sweeper(down.bank, true).sweep(NOW)).toMatchObject({ sent: 1 }); // told from the projection
    down.bank.silent = false;
    expect(await down.sweeper(down.bank, false).sweep(NOW)).toMatchObject({ scanned: 1, sent: 0 }); // flag turned off again: the bank lists it
    expect(down.sms.sent).toHaveLength(1);
  });

  it('a row older than the lookback is not noticed', async () => {
    const w = world({ projection: true, lookbackMs: 60 * 60_000 });
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n)); // posted at T0
    await w.ingest(s);
    expect(await w.sweeper().sweep(new Date(NOW.getTime() + 2 * 3_600_000))).toMatchObject({ scanned: 0, sent: 0 });
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1 });
  });

  it('the member rules are the bank path\'s: removed gets nothing, an opt-out and a missing phone are marked', async () => {
    const w = world({ projection: true });
    const gone = await w.student({ status: 'removed' });
    const quiet = await w.student();
    const nophone = await w.student({ phone: null });
    await new PostgresPreferenceStore(db).set(quiet.party, { optOut: ['money'] }, NOW);
    for (const s of [gone, quiet, nophone]) {
      w.bank.credit(s.accountRef, USD(100n));
      await w.ingest(s);
    }
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 2, sent: 0, failed: 0 });
    expect(w.sms.sent).toHaveLength(0);
    expect(await markers(gone.enrolment)).toBe(0);
    expect(await markers(quiet.enrolment)).toBeGreaterThan(0);
    expect(await markers(nophone.enrolment)).toBeGreaterThan(0);
  });

  it('quiet hours leave the row unmarked; a later sweep sends it once', async () => {
    let at = new Date('2026-12-07T21:30:00Z'); // 23:30 in Asia/Jerusalem
    const w = world({ projection: true, notifyAt: () => at });
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(100n));
    await w.ingest(s);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0, deferred: 1 });
    expect(await markers(s.enrolment)).toBe(0);
    at = new Date('2026-12-08T06:00:00Z');
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1, deferred: 0 });
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
    expect(w.sms.sent).toHaveLength(1);
  });

  // The high-water mark is the set of claims (T-1447 review): `recorded_at` is the CALLER's `now` of an ingest (a backfill run uses the run's start for every window it walks, a retried
  // hint or nightly repair its own), not the commit time, so no ordering by it can tell which rows were already seen.
  describe('rows are read by their claim, not by when they were recorded', () => {
    it('a row recorded behind rows already told (a late or retried ingest) is still told', async () => {
      const w = world({ projection: true });
      const s = await w.student();
      w.bank.credit(s.accountRef, USD(500n));
      await w.ingest(s); // recorded 09:05
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1 });
      w.bank.credit(s.accountRef, USD(600n));
      await w.ingest(s, new Date('2026-12-07T09:01:00Z')); // committed after, recorded four minutes BEFORE the first
      w.bank.credit(s.accountRef, USD(700n));
      await w.ingest(s, new Date('2026-12-07T09:02:00Z'));
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 2, sent: 2 });
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 0, sent: 0 });
      expect(w.sms.sent.map((n) => n.data.amount)).toEqual(['$5.00', '$6.00', '$7.00']);
    });

    it('a row whose send keeps throwing cannot starve later rows: a failing row goes behind the others', async () => {
      const w = world({ projection: true, entryPage: 3 });
      const s = await w.student();
      for (const a of [1n, 2n, 3n]) w.bank.credit(s.accountRef, USD(a)); // three poison rows, oldest ids
      await w.ingest(s, new Date('2026-12-07T09:05:00Z'));
      for (const a of [20n, 21n, 22n, 23n]) w.bank.credit(s.accountRef, USD(a));
      await w.ingest(s, new Date('2026-12-07T09:06:00Z'));
      w.sms.poison = new Set(['$0.01', '$0.02', '$0.03']);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 3, sent: 0, failed: 3 }); // the page holds only the three poison rows
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 3 }); // now the rows that never failed come first
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1, failed: 0, waiting: 3 }); // the failing rows wait and hold no place
      const after = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
      expect(await w.sweeper().sweep(after(5))).toMatchObject({ sent: 0, failed: 3 });
      expect(w.sms.sent.map((n) => n.data.amount).sort()).toEqual(['$0.20', '$0.21', '$0.22', '$0.23']);
      w.sms.poison.clear(); // the channel is back: the failing rows are still there to be told, never given up
      expect(await w.sweeper().sweep(after(20))).toMatchObject({ sent: 3, failed: 0 });
      expect(w.sms.sent.map((n) => n.data.amount).sort()).toEqual(['$0.01', '$0.02', '$0.03', '$0.20', '$0.21', '$0.22', '$0.23']);
    });

    it('501 rows behind a poison row are all told, within the page of 500', async () => {
      const w = world({ projection: true });
      const s = await w.student();
      w.sms.poison = new Set(['$0.01']);
      w.bank.credit(s.accountRef, USD(1n));
      await w.ingest(s, new Date('2026-12-07T09:05:00Z'));
      for (let i = 0; i < 501; i++) w.bank.credit(s.accountRef, USD(BigInt(10 + i)));
      await w.ingest(s, new Date('2026-12-07T09:06:00Z'));
      let sent = 0;
      for (let i = 0; i < 3; i++) sent += (await w.sweeper().sweep(NOW)).sent;
      expect(sent).toBe(501);
      expect(w.sms.sent).toHaveLength(501);
    }, 120_000);

    it('an entry whose bank key has no separator is counted as failed and skipped, never sent', async () => {
      const w = world({ projection: true });
      const s = await w.student();
      const accountId = await w.ingest(s);
      const entry = uuidv7(NOW);
      await db.query(`insert into ledger.projection_entry (id, account_id, direction, amount_minor, currency, posted_at, recorded_at) values ($1, $2, 'credit', 100, 'USD', $3, $4)`, [entry, accountId, T0, NOW]);
      await linkRef(db, { entityType: 'projection_entry', entityId: entry, provider: w.provider, externalId: 'no-separator' });
      expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 1, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 1, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
      expect(w.sms.attempts).toBe(0);
      expect(await markers(s.enrolment)).toBe(0);
    });
  });

  it('an entry holding only its own claim (the entry-id key) is not read or sent', async () => {
    const w = world({ projection: true });
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(700n));
    await w.ingest(s);
    const id = (await db.query<{ entity_id: string }>(`select entity_id from ops.external_ref where entity_type = 'projection_entry' and provider = $1`, [w.provider])).rows[0]!.entity_id;
    const h = entryNoticeHash(id);
    await putMarker(db, { kind: NOTICE_MARKER_KIND, subjectId: noticeSubjectId(h), value: s.enrolment, claim: h });
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 0, sent: 0 });
    expect(w.sms.attempts).toBe(0);
  });

  it('a crash between the two claim writes leaves the bank path\'s claim, so neither source tells the member again', async () => {
    const w = world({ projection: true });
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(700n));
    await w.ingest(s);
    let inserts = 0;
    const crashing = new Proxy(db, {
      get: (t, p, r) =>
        p === 'query'
          ? (sql: string, params?: readonly unknown[]) => {
              if (/insert into ops\.workflow_marker/.test(sql) && ++inserts === 2) throw new Error('crash between the writes');
              return t.query(sql, params);
            }
          : Reflect.get(t, p, r),
    });
    await expect(w.sweeper(w.bank, true, crashing).sweep(NOW)).rejects.toThrow('crash between');
    expect(w.sms.sent).toHaveLength(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 0, sent: 0 }); // the projection sweep, run again
    w.bank.silent = false;
    expect(await w.sweeper(w.bank, false).sweep(NOW)).toMatchObject({ scanned: 1, sent: 0 }); // the flag turned off: the bank path finds its claim
    expect(w.sms.sent).toHaveLength(1);
    expect(w.sms.attempts).toBe(1);
  });
});

describe('PerDiemNotices by push first (T-1613)', () => {
  const TOKEN = 'ExponentPushToken[member-one]';
  const markers = (enrolment: string) => count(`select count(*) n from ops.workflow_marker where kind = '${NOTICE_MARKER_KIND}' and value = '${enrolment}'`);
  const pushes = (w: ReturnType<typeof world>) => w.sms.sent.filter((n) => n.channel === 'push');
  const texts = (w: ReturnType<typeof world>) => w.sms.sent.filter((n) => n.channel === 'sms');

  // The same five cases over both sources: the bank listing (flag off) and the projection (`notify.projectionNotices` on) share one `tell`.
  describe.each([{ source: 'the bank listing', projection: false }, { source: 'the projection', projection: true }])('on $source', ({ projection }) => {
    /** One credited row of `amount`, visible to the sweep of this source. */
    const credited = async (w: ReturnType<typeof world>, s: { enrolment: string; accountRef: string }, amount: bigint) => {
      w.bank.credit(s.accountRef, USD(amount));
      if (projection) await w.ingest(s);
    };

    it('N1 a member with one device token gets one push and no SMS', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: '2026-12-07T08:00:00Z' }] });
      await credited(w, s, 2500n);
      expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 1, sent: 1, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
      expect(pushes(w)).toHaveLength(1);
      expect(pushes(w)[0]).toMatchObject({ channel: 'push', to: TOKEN, template: CREDIT_TEMPLATE, locale: 'en', category: 'money', data: { amount: '$25.00' } });
      expect(texts(w)).toHaveLength(0);
      expect(w.sms.attempts).toBe(1);
      expect(await markers(s.enrolment)).toBeGreaterThan(0);
    });

    it('N2 a member with no push token gets one SMS and no push attempt (characterization)', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ lastSeenAt: '2026-12-07T08:00:00Z' }] }); // a device that never registered a token
      await credited(w, s, 2500n);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1, failed: 0 });
      expect(texts(w)).toHaveLength(1);
      expect(texts(w)[0]).toMatchObject({ channel: 'sms', to: s.phone, template: CREDIT_TEMPLATE, data: { amount: '$25.00' } });
      expect(w.sms.attempts).toBe(1); // the one SMS: no push was tried
      expect(pushes(w)).toHaveLength(0);
    });

    it('N3 a push answered failed (a refused token, cleared) gives one SMS for the entry, and a replay sends nothing on either channel', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: '2026-12-07T08:00:00Z' }] });
      w.sms.failPush = true;
      await credited(w, s, 2500n);
      expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 1, sent: 1, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 1, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
      expect(pushes(w)).toHaveLength(0); // the failed push is not a delivery
      expect(texts(w)).toHaveLength(1);
      expect(texts(w)[0]).toMatchObject({ channel: 'sms', to: s.phone, template: CREDIT_TEMPLATE, locale: 'en', category: 'money', data: { amount: '$25.00' } });
      expect(w.sms.attempts).toBe(2); // one push, one SMS
      expect(await markers(s.enrolment)).toBeGreaterThan(0);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: projection ? 0 : 1, sent: 0, failed: 0 }); // the bank lists the row again; the marker answers it
      w.sms.failPush = false; // even with the push channel back, the answered entry is not told again
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
      expect(w.sms.attempts).toBe(2);
      expect(texts(w)).toHaveLength(1);
      expect(pushes(w)).toHaveLength(0);
    });

    it('N4 a push accepted, then a replay: nothing more on either channel', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: '2026-12-07T08:00:00Z' }] });
      await credited(w, s, 700n);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1 });
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: projection ? 0 : 1, sent: 0, failed: 0 });
      expect(pushes(w)).toHaveLength(1);
      expect(texts(w)).toHaveLength(0);
      expect(w.sms.attempts).toBe(1);
    });

    it('N5 a member with two devices with a token gets one push, on the more recently seen device, and no SMS', async () => {
      const w = world({ projection });
      const newer = 'ExponentPushToken[newer-device]';
      const s = await w.student({
        devices: [
          { token: newer, lastSeenAt: '2026-12-07T09:00:00Z' },
          { lastSeenAt: '2026-12-07T09:20:00Z' }, // the newest of all has no token: it is not a candidate
          { token: 'ExponentPushToken[older-device]', lastSeenAt: '2026-12-07T08:00:00Z' },
        ],
      });
      await credited(w, s, 900n);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1 });
      expect(pushes(w).map((n) => n.to)).toEqual([newer]);
      expect(texts(w)).toHaveLength(0);
      expect(w.sms.attempts).toBe(1);
    });

    it('a member with a token whose money allow-list is SMS only gets exactly one SMS and no push, and a replay sends nothing', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: '2026-12-07T08:00:00Z' }] });
      await new PostgresPreferenceStore(db).set(s.party, { channels: { money: ['sms'] } }, NOW);
      await credited(w, s, 2500n);
      expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 1, sent: 1, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
      expect(pushes(w)).toHaveLength(0);
      expect(texts(w)).toHaveLength(1);
      expect(texts(w)[0]).toMatchObject({ channel: 'sms', to: s.phone, template: CREDIT_TEMPLATE, data: { amount: '$25.00' } });
      expect(w.sms.attempts).toBe(1); // the push never reached the adapter: the gate answered it
      expect(await markers(s.enrolment)).toBeGreaterThan(0);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: projection ? 0 : 1, sent: 0, failed: 0 });
      expect(w.sms.attempts).toBe(1);
      expect(texts(w)).toHaveLength(1);
    });

    it('an allow-list with neither push nor SMS ends suppressed: nothing sent, not counted failed, the row marked', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: '2026-12-07T08:00:00Z' }] });
      await new PostgresPreferenceStore(db).set(s.party, { channels: { money: ['email'] } }, NOW);
      await credited(w, s, 100n);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0, failed: 0, deferred: 0 });
      expect(w.sms.attempts).toBe(0);
      expect(await markers(s.enrolment)).toBeGreaterThan(0);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, failed: 0 });
      expect(w.sms.attempts).toBe(0);
    });

    it('an opted-out member with a token gets neither a push nor an SMS, and the row is marked', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: '2026-12-07T08:00:00Z' }] });
      await new PostgresPreferenceStore(db).set(s.party, { optOut: ['money'] }, NOW);
      await credited(w, s, 100n);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0, failed: 0 });
      expect(w.sms.attempts).toBe(0);
      expect(await markers(s.enrolment)).toBeGreaterThan(0);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, failed: 0 });
      expect(w.sms.attempts).toBe(0);
    });

    // T-1646: push token hygiene at send time. The age limit, the clear of a refused token, and the pinned push-only case.
    const DAY = 86_400_000;
    const seen = (daysBefore: number, extraMs = 0) => new Date(NOW.getTime() - daysBefore * DAY - extraMs).toISOString();
    const tokenOf = async (w: ReturnType<typeof world>, party: string) => (await w.identity.listDevices(party)).map((d) => d.pushToken);

    it('H1 a push-only allow-list whose push is answered failed sends no SMS, counts the notice once, marks the row, and a replay sends nothing', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen(1) }] });
      await new PostgresPreferenceStore(db).set(s.party, { channels: { money: ['push'] } }, NOW);
      w.sms.failPush = true;
      w.sms.pushFailureCode = 'PROVIDER_UNAVAILABLE'; // a failure that clears no token: this case is about the channel gate only
      await credited(w, s, 2500n);
      expect(await w.sweeper().sweep(NOW)).toEqual({ scanned: 1, sent: 0, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 1, tokensCleared: 0, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
      expect(texts(w)).toHaveLength(0); // the SMS met the gate: not in the member's allow-list, so it ended suppressed
      expect(pushes(w)).toHaveLength(0);
      expect(w.sms.attempts).toBe(1); // the one push
      expect(await markers(s.enrolment)).toBeGreaterThan(0);
      w.sms.failPush = false;
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: projection ? 0 : 1, sent: 0, failed: 0 });
      expect(w.sms.attempts).toBe(1);
      expect(texts(w)).toHaveLength(0);
      expect(pushes(w)).toHaveLength(0);
    });

    it('H2 the newest device with a token is chosen only when seen within the age limit: 91 days goes by SMS, 89 days by push', async () => {
      const old = world({ projection });
      const a = await old.student({ devices: [{ token: 'ExponentPushToken[stale-newer]', lastSeenAt: seen(91) }, { token: 'ExponentPushToken[stale-older]', lastSeenAt: seen(120) }] });
      await credited(old, a, 100n);
      expect(await old.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1, failed: 0, tokensCleared: 0 });
      expect(pushes(old)).toHaveLength(0);
      expect(texts(old)).toHaveLength(1);
      expect(texts(old)[0]).toMatchObject({ channel: 'sms', to: a.phone });
      expect(old.sms.attempts).toBe(1); // no push attempt
      expect(await tokenOf(old, a.party)).toEqual(['ExponentPushToken[stale-newer]', 'ExponentPushToken[stale-older]']); // an old token is not chosen, and not cleared

      const fresh = world({ projection });
      const b = await fresh.student({ devices: [{ token: 'ExponentPushToken[fresh]', lastSeenAt: seen(89) }, { token: 'ExponentPushToken[stale]', lastSeenAt: seen(120) }] });
      await credited(fresh, b, 100n);
      expect(await fresh.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1, failed: 0 });
      expect(pushes(fresh).map((n) => n.to)).toEqual(['ExponentPushToken[fresh]']);
      expect(texts(fresh)).toHaveLength(0);
    });

    it('H2 the age limit is PUSH_DEVICE_MAX_AGE_DAYS before the run\'s now, counted inclusive: the limit itself is chosen, one millisecond past it is not', async () => {
      expect(PUSH_DEVICE_MAX_AGE_DAYS).toBe(90);
      const at = world({ projection });
      const a = await at.student({ devices: [{ token: TOKEN, lastSeenAt: seen(PUSH_DEVICE_MAX_AGE_DAYS) }] });
      await credited(at, a, 100n);
      expect(await at.sweeper().sweep(NOW)).toMatchObject({ sent: 1 });
      expect(pushes(at)).toHaveLength(1);
      const past = world({ projection });
      const b = await past.student({ devices: [{ token: TOKEN, lastSeenAt: seen(PUSH_DEVICE_MAX_AGE_DAYS, 1) }] });
      await credited(past, b, 100n);
      expect(await past.sweeper().sweep(NOW)).toMatchObject({ sent: 1 });
      expect(pushes(past)).toHaveLength(0);
      expect(texts(past)).toHaveLength(1);
    });

    it('H3 a push answered failed INVALID_RECIPIENT clears that token from its device row, goes by SMS once, is not counted failed, and the next notice goes by SMS with no push attempt', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen(1) }] });
      w.sms.failPush = true; // INVALID_RECIPIENT, the default of the simulator
      await credited(w, s, 100n);
      const first = await w.sweeper().sweep(NOW);
      expect(first).toEqual({ scanned: 1, sent: 1, unavailable: 0, unavailableCodes: {}, deferred: 0, failed: 0, tokensCleared: 1, receiptExpired: 0, receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
      expect(JSON.stringify(first)).not.toContain(TOKEN);
      expect(await tokenOf(w, s.party)).toEqual([undefined]);
      expect(texts(w)).toHaveLength(1);
      expect(w.sms.attempts).toBe(2); // one push, one SMS
      // The next notice for the member: no token on any device, so no push attempt.
      await credited(w, s, 200n);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1, failed: 0, tokensCleared: 0 });
      expect(w.sms.attempts).toBe(3); // one SMS, no push
      expect(texts(w).map((n) => n.data['amount'])).toEqual(expect.arrayContaining(['$1.00', '$2.00']));
      expect(pushes(w)).toHaveLength(0);
    });

    it('H3 within one run, the rows after a cleared token for the same member go by SMS with no further push attempt', async () => {
      const w = world({ projection: false });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen(1) }] });
      w.sms.failPush = true;
      w.bank.credit(s.accountRef, USD(100n));
      w.bank.credit(s.accountRef, USD(200n));
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 2, sent: 2, failed: 0, tokensCleared: 1 });
      expect(texts(w)).toHaveLength(2);
      expect(w.sms.attempts).toBe(3); // one push for the first row, two SMS
    });

    it('H4 a device that registered another token between the push and the clear keeps the new token, and the notice still goes by SMS', async () => {
      const w = world({ projection });
      const NEW = 'ExponentPushToken[member-new]';
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen(1) }] });
      w.sms.failPush = true;
      w.sms.duringPush = async () => {
        await w.identity.upsertDevice({ partyId: s.party, deviceId: 'dev-0', firstSeenAt: T0, lastSeenAt: NOW.toISOString(), pushToken: NEW });
      };
      await credited(w, s, 100n);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1, failed: 0, tokensCleared: 0 });
      expect(await tokenOf(w, s.party)).toEqual([NEW]);
      expect(texts(w)).toHaveLength(1);
    });

    it('H4 a refused token on a device row shared with another member clears nothing of the other member\'s row', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen(1) }] });
      const other = randomUUID();
      await w.identity.upsertDevice({ partyId: other, deviceId: 'dev-0', firstSeenAt: T0, lastSeenAt: seen(1), pushToken: TOKEN }); // the same install id and token under another party
      w.sms.failPush = true;
      await credited(w, s, 100n);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ tokensCleared: 1 });
      expect(await tokenOf(w, s.party)).toEqual([undefined]);
      expect(await tokenOf(w, other)).toEqual([TOKEN]);
    });

    it.each(['RATE_LIMITED', 'PROVIDER_UNAVAILABLE'] as const)('H5 a push answered failed %s clears nothing, and goes by SMS', async (code) => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen(1) }] });
      w.sms.failPush = true;
      w.sms.pushFailureCode = code;
      await credited(w, s, 100n);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1, failed: 0, tokensCleared: 0 });
      expect(await tokenOf(w, s.party)).toEqual([TOKEN]);
      expect(texts(w)).toHaveLength(1);
    });

    it('a failed clear does not lose the notice: the SMS still goes, nothing is counted cleared, the token stays', async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen(1) }] });
      w.sms.failPush = true;
      w.identity.clearPushTokenIf = async () => {
        throw new Error('connection reset');
      };
      await credited(w, s, 100n);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1, failed: 0, tokensCleared: 0 });
      expect(texts(w)).toHaveLength(1);
      expect(await tokenOf(w, s.party)).toEqual([TOKEN]);
    });
  });

  it('the push carries the amount and currency only: no memo, name, ref or balance (the SMS\'s own shape)', async () => {
    const w = world();
    const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: '2026-12-07T08:00:00Z' }] });
    w.bank.credit(s.accountRef, USD(2500n));
    await w.bank.move({ fromRef: s.accountRef, toRef: w.homeRef, amount: USD(1234n), memo: 'Dinner with Dana Cohen' }, 'move-key-1613');
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 2, sent: 2 });
    expect(pushes(w).map((n) => [n.template, n.data])).toEqual(expect.arrayContaining([[CREDIT_TEMPLATE, { amount: '$25.00' }], [DEBIT_TEMPLATE, { amount: '$12.34' }]]));
    expect(JSON.stringify(w.sms.sent)).not.toMatch(/Dana|Dinner|Credit|d:chap|Noa/);
  });

  it('a failed push for a member with no phone has no fallback: counted failed, marked, not retried', async () => {
    const w = world();
    const s = await w.student({ phone: null, devices: [{ token: TOKEN, lastSeenAt: '2026-12-07T08:00:00Z' }] });
    w.sms.failPush = true;
    w.bank.credit(s.accountRef, USD(100n));
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 0, failed: 1 });
    expect(texts(w)).toHaveLength(0);
    expect(await markers(s.enrolment)).toBe(1);
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, failed: 0 });
    expect(w.sms.attempts).toBe(1);
  });

  const NIGHT = new Date('2026-12-07T21:30:00Z'); // 23:30 in Asia/Jerusalem
  const BEFORE_SEVEN = new Date('2026-12-08T04:59:00Z'); // 06:59
  const SEVEN = new Date('2026-12-08T05:00:00Z'); // 07:00
  /** A member with a phone and one token, and one posted row, in a world whose notify clock the test moves. */
  const nightWorld = async () => {
    const clock = { now: NIGHT };
    const w = world({ notifyAt: () => clock.now });
    const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: '2026-12-07T08:00:00Z' }] });
    w.bank.credit(s.accountRef, USD(100n));
    return { w, s, clock };
  };

  it('a push at 23:30 is sent and marked at once, and the morning run sends nothing', async () => {
    const { w, s, clock } = await nightWorld();
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1, deferred: 0, failed: 0 });
    expect(await markers(s.enrolment)).toBe(1);
    clock.now = SEVEN;
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, deferred: 0 });
    expect(pushes(w)).toHaveLength(1);
    expect(texts(w)).toHaveLength(0);
  });

  it.each(['INVALID_RECIPIENT', 'RATE_LIMITED'] as const)('a push that fails at 23:30 (%s) sends no SMS until 07:00, then one SMS, and one message in total', async (code) => {
    const { w, s, clock } = await nightWorld();
    w.sms.failPush = true;
    w.sms.pushFailureCode = code;
    for (const at of [NIGHT, BEFORE_SEVEN]) {
      clock.now = at;
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, deferred: 1, failed: 0 });
    }
    // Calls to the port by 06:59: a refused token is cleared and not asked again; otherwise each run asks for the push, under the one key.
    expect(w.sms.attempts).toBe(code === 'INVALID_RECIPIENT' ? 1 : 2);
    expect(w.sms.sent).toHaveLength(0);
    expect(await markers(s.enrolment)).toBe(0);
    clock.now = SEVEN;
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1, deferred: 0 });
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
    expect(texts(w)).toHaveLength(1);
    expect(w.sms.sent).toHaveLength(1);
  });

  it('a push that fails at 23:30 and is accepted on the next run sends no SMS', async () => {
    const { w, s, clock } = await nightWorld();
    w.sms.failPush = true;
    w.sms.pushFailureCode = 'PROVIDER_UNAVAILABLE';
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, deferred: 1 });
    const again = w.independent(); // an adapter with no cached failure for the push key
    expect(await again.sweeper().sweep(NOW)).toMatchObject({ sent: 1, deferred: 0 });
    expect(await markers(s.enrolment)).toBe(1);
    clock.now = SEVEN;
    expect(await again.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
    expect(again.sms2.sent.map((n) => n.channel)).toEqual(['push']);
    expect(w.sms.sent).toHaveLength(0);
  });

  /** The Expo adapter over a fake transport, ONE instance for every run (it answers a repeated key from its store); `refused` tokens get DeviceNotRegistered. */
  const expoPush = () => {
    const asked: string[] = [];
    const refused = new Set<string>();
    const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      const [m] = JSON.parse(String(init?.body)) as { to: string }[];
      asked.push(m!.to);
      const ticket = refused.has(m!.to) ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: randomUUID() };
      return new Response(JSON.stringify({ data: [ticket] }));
    }) as typeof globalThis.fetch;
    const text = { title: { en: 't', he: 't' }, body: { en: 'b', he: 'b' } };
    return { asked, refused, adapter: new ExpoPushNotifyAdapter({ templates: { [CREDIT_TEMPLATE]: text, [DEBIT_TEMPLATE]: text }, fetch }) };
  };
  /** `nightWorld` with the Expo adapter for the push and the simulator for the SMS; `run` is one sweep with a new NotifyService over the same adapters. */
  const expoNight = async () => {
    const night = await nightWorld();
    const expo = expoPush();
    const port: NotifyPort = { send: (n, key) => (n.channel === 'push' ? expo.adapter.send(n, key) : night.w.sms.send(n, key)), getDelivery: (id) => expo.adapter.getDelivery(id) };
    const run = () => night.w.sweeper(night.w.bank, false, db, notifierOf(new NotifyService(port, new PostgresPreferenceStore(db), () => night.clock.now), port)).sweep(NOW);
    const register = (pushToken: string) => night.w.identity.upsertDevice({ partyId: night.s.party, deviceId: 'dev-0', firstSeenAt: T0, lastSeenAt: NOW.toISOString(), pushToken });
    const tokens = async () => (await night.w.identity.listDevices(night.s.party)).map((d) => d.pushToken);
    return { ...night, expo, run, register, tokens };
  };
  const NEXT = 'ExponentPushToken[member-next]';

  it('a token refused at 23:30 is cleared, the next token gets the push on the next run and stays, and no SMS follows', async () => {
    const { w, s, clock, expo, run, register, tokens } = await expoNight();
    expo.refused.add(TOKEN);
    expect(await run()).toMatchObject({ sent: 0, deferred: 1, tokensCleared: 1 });
    expect(await tokens()).toEqual([undefined]);
    await register(NEXT);
    expect(await run()).toMatchObject({ sent: 1, deferred: 0, tokensCleared: 0 });
    expect(await tokens()).toEqual([NEXT]);
    expect(await markers(s.enrolment)).toBe(1);
    clock.now = SEVEN;
    expect(await run()).toMatchObject({ sent: 0 });
    expect(expo.asked).toEqual([TOKEN, NEXT]);
    expect(w.sms.sent).toHaveLength(0);
  });

  it('a second refused token is cleared on its own answer, and one SMS goes after quiet hours', async () => {
    const { w, clock, expo, run, register, tokens } = await expoNight();
    expo.refused.add(TOKEN).add(NEXT);
    expect(await run()).toMatchObject({ deferred: 1, tokensCleared: 1 });
    await register(NEXT);
    expect(await run()).toMatchObject({ deferred: 1, tokensCleared: 1 });
    expect(expo.asked).toEqual([TOKEN, NEXT]);
    expect(await tokens()).toEqual([undefined]);
    clock.now = SEVEN;
    expect(await run()).toMatchObject({ sent: 1 });
    expect(await run()).toMatchObject({ sent: 0 });
    expect(w.sms.sent.map((n) => n.channel)).toEqual(['sms']);
  });
});

describe('PerDiemNotices reads the push receipt (T-1647)', () => {
  const TOKEN = 'ExponentPushToken[receipt-one]';
  const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
  /** `minutes` after NOW, or `ms` when given: the clock of a later sweep. */
  const at = (minutes: number, ms = 0) => new Date(NOW.getTime() + minutes * 60_000 + ms);
  const pushes = (w: ReturnType<typeof world>) => w.sms.sent.filter((n) => n.channel === 'push');
  const texts = (w: ReturnType<typeof world>) => w.sms.sent.filter((n) => n.channel === 'sms');
  const seen = '2026-12-07T08:00:00Z';
  const tokenOf = async (w: ReturnType<typeof world>, party: string) => (await w.identity.listDevices(party)).map((d) => d.pushToken);

  /** The receipt markers of one member, with the try, failed and done markers that share their subject. */
  const receiptRows = async (party: string) =>
    (
      await db.query<{ kind: string; subject_id: string; seq: number; value: string; claim: string | null }>(
        `select kind, subject_id, seq, value, claim from ops.workflow_marker
          where kind like 'perdiem_push_receipt%' and subject_id in (select subject_id from ops.workflow_marker where kind = $1 and value like $2)
          order by kind, seq`,
        [RECEIPT_MARKER_KIND, `%"partyId":"${party}"%`],
      )
    ).rows;
  const ofKind = async (party: string, kind: string) => (await receiptRows(party)).filter((r) => r.kind === kind);
  /** Moves the member's receipt markers to `when` (the table stamps the database clock, which is not the test's NOW). */
  const receiptAt = async (party: string, when: Date) => {
    await db.query(`update ops.workflow_marker set created_at = $1 where kind = $2 and value like $3`, [when, RECEIPT_MARKER_KIND, `%"partyId":"${party}"%`]);
  };

  // Every test starts without another test's receipts in range: they are parked beyond any age the sweep reads, and an SMS another test left owed (a failed marker with no
  // answer) is closed, because an owed SMS is read whatever its age.
  beforeEach(async () => {
    await db.query(`update ops.workflow_marker set created_at = 'infinity' where kind = $1`, [RECEIPT_MARKER_KIND]);
    await db.query(
      `insert into ops.workflow_marker (kind, subject_id, seq, value, claim) select $1, subject_id, 1, 'test_reset', 'reset:' || subject_id::text from ops.workflow_marker where kind = $2 on conflict do nothing`,
      [RECEIPT_DONE_KIND, RECEIPT_FAILED_KIND],
    );
  });

  describe.each([{ source: 'the bank listing', projection: false }, { source: 'the projection', projection: true }])('on $source', ({ projection }) => {
    const credited = async (w: ReturnType<typeof world>, s: { enrolment: string; accountRef: string }, amount: bigint) => {
      w.bank.credit(s.accountRef, USD(amount));
      if (projection) await w.ingest(s);
    };
    /** A member with one token (and a phone, unless `noPhone`), a push the channel queued, and the receipt marker moved to NOW. */
    const queued = async (w: ReturnType<typeof world>, amount = 2500n, noPhone = false) => {
      w.sms.queuePush = true;
      const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen }], ...(noPhone ? { phone: null } : {}) });
      await credited(w, s, amount);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 1, sent: 1, failed: 0 });
      await receiptAt(s.party, NOW);
      return s;
    };

    it('R6 a push accepted as queued records one receipt marker under the notice\'s subject and claim: message id, device, party, token hash, amount, currency and template, and no token and no phone', async () => {
      const w = world({ projection });
      const s = await queued(w);
      const rows = await ofKind(s.party, RECEIPT_MARKER_KIND);
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.seq).toBe(0);
      expect(JSON.parse(row.value)).toEqual({ messageId: pushes(w)[0]!.messageId, deviceId: 'dev-0', partyId: s.party, tokenHash: sha256(TOKEN), amount: '2500', currency: 'USD', template: CREDIT_TEMPLATE, locale: 'en' });
      expect(row.value).not.toContain(TOKEN);
      expect(row.value).not.toContain(s.phone!);
      expect(row.claim).toMatch(/^[0-9a-f]{64}$/);
      expect(row.subject_id).toBe(noticeSubjectId(row.claim!));
      const notices = (await db.query<{ claim: string | null }>(`select claim from ops.workflow_marker where kind = $1 and value = $2`, [NOTICE_MARKER_KIND, s.enrolment])).rows;
      expect(notices.map((n) => n.claim)).toContain(row.claim); // the notice is marked as today, and the receipt is keyed by the same hash
      expect(texts(w)).toHaveLength(0);
    });

    it('R6 a replay of the notice records no second receipt marker, and a push the adapter answered sent (no receipt to wait for) records none', async () => {
      const w = world({ projection });
      const s = await queued(w);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0 });
      expect(await ofKind(s.party, RECEIPT_MARKER_KIND)).toHaveLength(1);
      const direct = world({ projection }); // queuePush off: the simulator answers `sent`
      const t = await direct.student({ devices: [{ token: TOKEN, lastSeenAt: seen }] });
      await credited(direct, t, 700n);
      expect(await direct.sweeper().sweep(NOW)).toMatchObject({ sent: 1 });
      expect(pushes(direct)).toHaveLength(1);
      expect(await receiptRows(t.party)).toHaveLength(0);
    });

    it('R2 a receipt that is ok: no SMS, the done marker is written once, a second run reads nothing; a receipt younger than the minimum age is not read', async () => {
      const w = world({ projection });
      const s = await queued(w);
      w.sms.receipt = 'ok';
      expect(await w.sweeper().sweep(at(0, RECEIPT_MIN_AGE_MS - 1))).toMatchObject({ receiptExpired: 0 });
      expect(w.sms.receiptReads).toHaveLength(0); // one millisecond short of the minimum age: the push service may not have tried yet
      expect(await receiptRows(s.party)).toHaveLength(1);
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ failed: 0, tokensCleared: 0, receiptExpired: 0 });
      expect(w.sms.receiptReads).toEqual([pushes(w)[0]!.messageId]);
      const done = await ofKind(s.party, RECEIPT_DONE_KIND);
      expect(done).toHaveLength(1);
      expect(done[0]).toMatchObject({ seq: 0, value: 'sent', claim: (await ofKind(s.party, RECEIPT_MARKER_KIND))[0]!.claim });
      expect(await ofKind(s.party, RECEIPT_TRY_KIND)).toHaveLength(1);
      expect(await ofKind(s.party, RECEIPT_FAILED_KIND)).toHaveLength(0);
      expect(texts(w)).toHaveLength(0);
      expect(await tokenOf(w, s.party)).toEqual([TOKEN]);
      expect(await w.sweeper().sweep(at(30))).toMatchObject({ sent: 0, receiptExpired: 0 });
      expect(w.sms.receiptReads).toHaveLength(1); // the done marker answers it: nothing is read again
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toHaveLength(1);
      expect(w.sms.attempts).toBe(1); // the one push
    });

    it('R3 a receipt still pending writes nothing and is read again; at the maximum age it is no longer read and receiptExpired counts it once', async () => {
      const w = world({ projection });
      const s = await queued(w);
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ receiptExpired: 0 });
      expect(await w.sweeper().sweep(at(0, RECEIPT_MAX_AGE_MS - 1))).toMatchObject({ receiptExpired: 0 });
      expect(w.sms.receiptReads).toHaveLength(2); // read on every run until the limit
      expect((await receiptRows(s.party)).map((r) => r.kind)).toEqual([RECEIPT_MARKER_KIND]); // pending wrote nothing: no try, done or failed marker
      expect(await w.sweeper().sweep(at(0, RECEIPT_MAX_AGE_MS))).toMatchObject({ receiptExpired: 1, sent: 0, failed: 0 });
      expect(w.sms.receiptReads).toHaveLength(2); // the expired marker is not read
      expect(await w.sweeper().sweep(at(0, RECEIPT_MAX_AGE_MS + 60_000))).toMatchObject({ receiptExpired: 0 });
      expect(w.sms.receiptReads).toHaveLength(2);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ value: 'expired' })]);
      expect(texts(w)).toHaveLength(0);
      expect(await tokenOf(w, s.party)).toEqual([TOKEN]);
    });

    it('a receipt lookup that throws writes nothing and is read again on the next run', async () => {
      const w = world({ projection });
      const s = await queued(w);
      w.sms.receipt = 'throws';
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ failed: 0, receiptExpired: 0, receiptLookupFailed: 1 }); // the loss shows in the result
      expect(w.sms.receiptReads).toHaveLength(1);
      expect((await receiptRows(s.party)).map((r) => r.kind)).toEqual([RECEIPT_MARKER_KIND]);
      w.sms.receipt = 'ok';
      expect(await w.sweeper().sweep(at(25))).toMatchObject({ receiptLookupFailed: 0, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
      expect(w.sms.receiptReads).toHaveLength(2);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toHaveLength(1);
    });

    /** A member whose push was queued (at NOW) and whose receipt will read `code`; the notify clock of a run is the world's `notifyAt`. */
    const failedReceipt = async (code: 'DeviceNotRegistered' | 'MessageRateExceeded', o: { notifyAt?: () => Date; noPhone?: boolean } = {}) => {
      const w = world({ projection, ...(o.notifyAt ? { notifyAt: o.notifyAt } : {}) });
      const s = await queued(w, 2500n, o.noPhone === true);
      w.sms.receipt = code;
      const claim = (await ofKind(s.party, RECEIPT_MARKER_KIND))[0]!.claim!;
      return { w, s, claim };
    };
    const QUIET = new Date('2026-12-07T21:30:00Z'); // 23:30 in Asia/Jerusalem
    const OPEN = new Date('2026-12-08T06:00:00Z'); // 08:00, quiet hours over
    const smsOf = (sms: FlakySms) => sms.sent.filter((n) => n.channel === 'sms');
    /** One more run on fresh objects (its own NotifyService and adapter), `minutes` after NOW: no in-process cache carries over. */
    const runAgain = async (w: ReturnType<typeof world>, minutes: number) => {
      const again = w.independent();
      const result = await again.sweeper().sweep(at(minutes));
      return { ...again, result };
    };

    it('R1 a receipt DeviceNotRegistered read 20 minutes later clears the token and sends one SMS under the notice key; a second run with fresh objects sends nothing and clears nothing', async () => {
      const { w, s, claim } = await failedReceipt('DeviceNotRegistered');
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ tokensCleared: 1, receiptFallbacks: 1, failed: 0, deferred: 0, receiptExpired: 0, sent: 0 });
      expect(await tokenOf(w, s.party)).toEqual([undefined]);
      expect(texts(w)).toHaveLength(1);
      expect(texts(w)[0]).toMatchObject({ to: s.phone, template: CREDIT_TEMPLATE, data: { amount: '$25.00' }, category: 'money' });
      expect(w.sms.smsKeys).toEqual([noticeKey(claim)]); // the notice's own SMS key, which an accepted push never used
      expect(await ofKind(s.party, RECEIPT_FAILED_KIND)).toEqual([expect.objectContaining({ seq: 0, value: 'INVALID_RECIPIENT' })]);
      expect(await ofKind(s.party, RECEIPT_TRY_KIND)).toEqual([expect.objectContaining({ seq: 0 })]);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 1, value: 'fallback' })]);
      expect(w.sms.receiptReads).toHaveLength(1);
      // A later run builds new objects, so only the markers can stop a second SMS.
      const again = await runAgain(w, 30);
      expect(again.result).toMatchObject({ tokensCleared: 0, receiptFallbacks: 0, failed: 0, deferred: 0 });
      expect(smsOf(again.sms2)).toHaveLength(0);
      expect(again.sms2.attempts).toBe(0);
      expect(texts(w)).toHaveLength(1);
      expect(await ofKind(s.party, RECEIPT_TRY_KIND)).toHaveLength(1);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toHaveLength(1);
    });

    it('R3b a receipt failed with another error sends one SMS and leaves the token', async () => {
      const { w, s } = await failedReceipt('MessageRateExceeded');
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ tokensCleared: 0, receiptFallbacks: 1, failed: 0 });
      expect(await ofKind(s.party, RECEIPT_FAILED_KIND)).toEqual([expect.objectContaining({ value: 'PROVIDER_UNAVAILABLE' })]);
      expect(await tokenOf(w, s.party)).toEqual([TOKEN]);
      expect(texts(w)).toHaveLength(1);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 1, value: 'fallback' })]);
      expect(smsOf((await runAgain(w, 30)).sms2)).toHaveLength(0);
      expect(texts(w)).toHaveLength(1);
    });

    it('R4 a device that registered another token before the receipt keeps it (the row\'s hash is not the marker\'s), and the SMS still goes', async () => {
      const { w, s } = await failedReceipt('DeviceNotRegistered');
      const NEW = 'ExponentPushToken[receipt-new]';
      await w.identity.upsertDevice({ partyId: s.party, deviceId: 'dev-0', firstSeenAt: T0, lastSeenAt: at(5).toISOString(), pushToken: NEW });
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ tokensCleared: 0, receiptFallbacks: 1 });
      expect(await tokenOf(w, s.party)).toEqual([NEW]);
      expect(texts(w)).toHaveLength(1);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toHaveLength(1);
    });

    it('R4 a device row that holds no token at the read is left alone, and the SMS still goes', async () => {
      const { w, s } = await failedReceipt('DeviceNotRegistered');
      expect(await w.identity.clearPushTokenIf(s.party, 'dev-0', TOKEN)).toBe(true); // another path cleared it already
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ tokensCleared: 0, receiptFallbacks: 1 });
      expect(await tokenOf(w, s.party)).toEqual([undefined]);
      expect(texts(w)).toHaveLength(1);
    });

    it('R4b a token registered between the read and the clear stays (the clear is a compare-and-clear), and the SMS still goes', async () => {
      const { w, s } = await failedReceipt('DeviceNotRegistered');
      const NEW = 'ExponentPushToken[receipt-race]';
      const racing: PerDiemNoticesDeps['identity'] = {
        findUser: (p) => w.identity.findUser(p),
        listDevices: (p) => w.identity.listDevices(p),
        clearPushTokenIf: async (p, d, t) => {
          await w.identity.upsertDevice({ partyId: p, deviceId: d, firstSeenAt: T0, lastSeenAt: at(19).toISOString(), pushToken: NEW }); // lands after the row was read, before the clear
          return w.identity.clearPushTokenIf(p, d, t);
        },
      };
      expect(await w.sweeper(w.bank, projection, db, notifierOf(new NotifyService(w.sms, new PostgresPreferenceStore(db), () => NOW), w.sms), racing).sweep(at(20))).toMatchObject({ tokensCleared: 0, receiptFallbacks: 1 });
      expect(await tokenOf(w, s.party)).toEqual([NEW]);
      expect(texts(w)).toHaveLength(1);
    });

    it('R5 an SMS fallback in quiet hours is deferred: no done marker, no SMS; the next run outside quiet hours sends it once, and the run after that sends nothing', async () => {
      let notifyNow = NOW;
      const { w, s } = await failedReceipt('DeviceNotRegistered', { notifyAt: () => notifyNow });
      notifyNow = QUIET;
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ deferred: 1, receiptFallbacks: 0, failed: 0 });
      expect(texts(w)).toHaveLength(0);
      expect(await ofKind(s.party, RECEIPT_FAILED_KIND)).toHaveLength(1);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toHaveLength(0);
      notifyNow = OPEN;
      const second = await runAgain(w, 30);
      expect(second.result).toMatchObject({ deferred: 0, receiptFallbacks: 1, tokensCleared: 0 });
      expect(smsOf(second.sms2)).toHaveLength(1);
      expect(second.sms2.receiptReads).toHaveLength(0); // an owed SMS does not ask for the receipt again
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 1, value: 'fallback' })]);
      expect((await ofKind(s.party, RECEIPT_TRY_KIND)).map((r) => r.seq)).toEqual([0, 1]); // the deferral took attempt 0, the send attempt 1
      const third = await runAgain(w, 40);
      expect(smsOf(third.sms2)).toHaveLength(0);
      expect(third.sms2.attempts).toBe(0);
      expect(texts(w)).toHaveLength(0);
    });

    it('R7 an SMS deferred past RECEIPT_MAX_AGE is still owed: it is read on every run whatever its age, goes on a later run once, and is never expired', async () => {
      let notifyNow = NOW;
      const { w, s } = await failedReceipt('DeviceNotRegistered', { notifyAt: () => notifyNow });
      notifyNow = QUIET;
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ deferred: 1 });
      expect(await w.sweeper().sweep(at(0, RECEIPT_MAX_AGE_MS + 60_000))).toMatchObject({ deferred: 1, receiptExpired: 0 }); // past the age limit, still read
      notifyNow = OPEN;
      const later = w.independent();
      expect(await later.sweeper().sweep(at(0, RECEIPT_MAX_AGE_MS + 3_600_000))).toMatchObject({ deferred: 0, receiptFallbacks: 1, receiptExpired: 0 });
      expect(smsOf(later.sms2)).toHaveLength(1);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 1, value: 'fallback' })]);
      expect(smsOf((await runAgain(w, 25 * 60 + 5)).sms2)).toHaveLength(0);
      expect(texts(w)).toHaveLength(0);
      expect(w.sms.receiptReads).toHaveLength(1); // the receipt itself was read once
    });

    it('R8 (SMS) two overlapping runs over the same failed receipt, with separate NotifyService and adapter objects, send one SMS, count one fallback and write one done marker', async () => {
      const { w, s } = await failedReceipt('DeviceNotRegistered');
      const other = w.independent();
      other.sms2.queuePush = true;
      other.sms2.receipt = 'DeviceNotRegistered';
      const hold = () => new Promise<void>((r) => setTimeout(r, 40)); // the run in the middle of its SMS is still there when the other one looks
      w.sms.duringSms = hold;
      other.sms2.duringSms = hold;
      const [a, b] = await Promise.all([w.sweeper().sweep(at(20)), other.sweeper().sweep(at(20))]);
      expect(a.receiptFallbacks + b.receiptFallbacks).toBe(1);
      expect(a.tokensCleared + b.tokensCleared).toBe(1);
      expect(texts(w).length + smsOf(other.sms2).length).toBe(1);
      expect(await ofKind(s.party, RECEIPT_TRY_KIND)).toEqual([expect.objectContaining({ seq: 0 })]);
      expect(await ofKind(s.party, RECEIPT_FAILED_KIND)).toHaveLength(1);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toHaveLength(1);
      expect(await tokenOf(w, s.party)).toEqual([undefined]);
    });

    it('R8 (re-read) a run that listed the owed SMS before another run finished it does not send again: it re-reads the done marker after winning its own attempt', async () => {
      let notifyNow = NOW;
      const { w, s } = await failedReceipt('DeviceNotRegistered', { notifyAt: () => notifyNow });
      notifyNow = QUIET;
      await w.sweeper().sweep(at(20)); // deferred: owed, attempt 0 taken
      notifyNow = OPEN;
      const first = w.independent();
      const second = w.independent();
      let finished: Promise<unknown> | undefined;
      // The second run lists the owed receipt, and the first run then completes (SMS and done marker) before the second goes on.
      const slow = {
        query: async (sql: string, params?: readonly unknown[]) => {
          const r = await db.query(sql, params);
          if (/as tries/.test(sql) && r.rows.length > 0 && !finished) finished = first.sweeper().sweep(at(30));
          if (finished) await finished;
          return r;
        },
        transaction: db.transaction.bind(db),
      } as unknown as Database;
      const result = await second.sweeper(slow).sweep(at(30));
      expect(result).toMatchObject({ receiptFallbacks: 0, deferred: 0 });
      expect(smsOf(first.sms2)).toHaveLength(1);
      expect(smsOf(second.sms2)).toHaveLength(0);
      expect(second.sms2.attempts).toBe(0);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toHaveLength(1);
    });

    it('an expired marker written beside a failed one does not cancel the SMS: it is owed, goes once, and its done marker is its own', async () => {
      const { w, s, claim } = await failedReceipt('DeviceNotRegistered');
      const receipt = (await ofKind(s.party, RECEIPT_MARKER_KIND))[0]!;
      await putMarker(db, { kind: RECEIPT_FAILED_KIND, subjectId: receipt.subject_id, value: 'INVALID_RECIPIENT' });
      await putMarker(db, { kind: RECEIPT_DONE_KIND, subjectId: receipt.subject_id, value: 'expired', claim }); // a slow read finished after another run's expiry query listed it
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ receiptFallbacks: 1, tokensCleared: 1, receiptExpired: 0 });
      expect(texts(w)).toHaveLength(1);
      expect((await ofKind(s.party, RECEIPT_DONE_KIND)).map((r) => [r.seq, r.value])).toEqual([[0, 'expired'], [1, 'fallback']]);
      expect(smsOf((await runAgain(w, 30)).sms2)).toHaveLength(0);
      expect(texts(w)).toHaveLength(1);
    });

    it('a receipt whose SMS throws stays owed: counted failed, no done marker, and the next run sends it once', async () => {
      const { w, s } = await failedReceipt('DeviceNotRegistered');
      w.sms.failNext = 1;
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ failed: 1, receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
      expect(texts(w)).toHaveLength(0);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toHaveLength(0);
      expect(await w.sweeper().sweep(at(25))).toMatchObject({ failed: 0, receiptFallbacks: 1, tokensCleared: 0 });
      expect(texts(w)).toHaveLength(1);
      expect(await ofKind(s.party, RECEIPT_TRY_KIND)).toHaveLength(2);
      expect(await w.sweeper().sweep(at(30))).toMatchObject({ receiptFallbacks: 0, receiptFallbacksAbandoned: 0 });
      expect(texts(w)).toHaveLength(1);
    });

    it('a member who opted out of money gets no SMS fallback: the done marker is written, nothing is counted as sent or failed', async () => {
      const { w, s } = await failedReceipt('MessageRateExceeded');
      await new PostgresPreferenceStore(db).set(s.party, { optOut: ['money'] }, NOW);
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ receiptFallbacks: 0, failed: 0, deferred: 0 });
      expect(texts(w)).toHaveLength(0);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 1, value: 'suppressed' })]);
    });

    it('a member with no phone gets no SMS fallback: the done marker is written and the token is still cleared', async () => {
      const { w, s } = await failedReceipt('DeviceNotRegistered', { noPhone: true });
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ receiptFallbacks: 0, failed: 1, tokensCleared: 1 }); // T-1613's rule: a failed push with no fallback is counted failed, once
      expect(texts(w)).toHaveLength(0);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 1, value: 'no_phone' })]);
      expect(await w.sweeper().sweep(at(30))).toMatchObject({ failed: 0 }); // answered: not counted again
    });

    it('a member whose money allow-list has no SMS is answered at the gate: counted failed once, the done marker is written, no SMS', async () => {
      const { w, s } = await failedReceipt('MessageRateExceeded');
      await new PostgresPreferenceStore(db).set(s.party, { channels: { money: ['push'] } }, NOW);
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ receiptFallbacks: 0, failed: 1, deferred: 0 });
      expect(texts(w)).toHaveLength(0);
      expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 1, value: 'unreachable' })]);
      expect(await w.sweeper().sweep(at(30))).toMatchObject({ failed: 0 });
    });

    /** An owed SMS (a failed marker, as a racing read leaves it) that has already used `n` attempts, as crashed runs would have left it. */
    const worn = async (code: Awaited<ReturnType<typeof failedReceipt>>, n: number) => {
      const receipt = (await ofKind(code.s.party, RECEIPT_MARKER_KIND))[0]!;
      await putMarker(db, { kind: RECEIPT_FAILED_KIND, subjectId: receipt.subject_id, value: 'MessageRateExceeded' });
      for (let i = 0; i < n; i += 1) await putMarker(db, { kind: RECEIPT_TRY_KIND, subjectId: receipt.subject_id, seq: i, value: 'crashed' });
      return receipt;
    };

    it('an owed SMS that has used every attempt is given up in the open: the done marker `abandoned`, counted once, no SMS, and never read again', async () => {
      const f = await failedReceipt('DeviceNotRegistered');
      await worn(f, FALLBACK_TRIES_RECORDED);
      expect(await f.w.sweeper().sweep(at(20))).toMatchObject({ receiptFallbacksAbandoned: 1, receiptFallbacks: 0, tokensCleared: 0, failed: 0 });
      expect(texts(f.w)).toHaveLength(0);
      expect(await ofKind(f.s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 1, value: 'abandoned', claim: `${f.claim}:fallback` })]);
      expect(await tokenOf(f.w, f.s.party)).toEqual([TOKEN]);
      expect(await f.w.sweeper().sweep(at(30))).toMatchObject({ receiptFallbacksAbandoned: 0 });
      expect(await ofKind(f.s.party, RECEIPT_TRY_KIND)).toHaveLength(FALLBACK_TRIES_RECORDED); // giving up takes no attempt
    });

    it('an owed SMS with one attempt left still goes (the bound is the attempts, not one fewer)', async () => {
      const f = await failedReceipt('MessageRateExceeded');
      await worn(f, FALLBACK_TRIES_RECORDED - 1);
      expect(await f.w.sweeper().sweep(at(20))).toMatchObject({ receiptFallbacksAbandoned: 0, receiptFallbacks: 1 });
      expect(texts(f.w)).toHaveLength(1);
      expect((await ofKind(f.s.party, RECEIPT_TRY_KIND)).map((r) => r.seq).pop()).toBe(FALLBACK_TRIES_RECORDED - 1);
      expect(await ofKind(f.s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 1, value: 'fallback' })]);
    });

    it('a receipt another run answered after this run listed it is not given up: `abandoned` is written only for an SMS still owed', async () => {
      const f = await failedReceipt('MessageRateExceeded');
      const receipt = await worn(f, FALLBACK_TRIES_RECORDED);
      const answering = {
        query: async (sql: string, params?: readonly unknown[]) => {
          const r = await db.query(sql, params);
          if (/as tries/.test(sql)) await putMarker(db, { kind: RECEIPT_DONE_KIND, subjectId: receipt.subject_id, value: 'sent', claim: f.claim }); // answered between the listing and the give-up
          return r;
        },
        transaction: db.transaction.bind(db),
      } as unknown as Database;
      expect(await f.w.sweeper(f.w.bank, projection, answering).sweep(at(20))).toMatchObject({ receiptFallbacksAbandoned: 0, receiptFallbacks: 0 });
      expect(await ofKind(f.s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 0, value: 'sent' })]);
    });

    it('owed receipts are read fewest attempts first, not oldest first: a newer receipt with no attempt is sent before an older one that has had five', async () => {
      const w = world({ projection });
      w.sms.queuePush = true;
      const a = await w.student({ devices: [{ token: 'ExponentPushToken[order-a]', lastSeenAt: seen }] });
      const b = await w.student({ devices: [{ token: 'ExponentPushToken[order-b]', lastSeenAt: seen }] });
      await credited(w, a, 111n);
      await credited(w, b, 222n);
      await w.sweeper().sweep(NOW);
      await receiptAt(a.party, at(0, -60_000)); // older
      await receiptAt(b.party, NOW);
      for (const m of [a, b]) {
        const r = (await ofKind(m.party, RECEIPT_MARKER_KIND))[0]!;
        await putMarker(db, { kind: RECEIPT_FAILED_KIND, subjectId: r.subject_id, value: 'MessageRateExceeded' });
        if (m === a) for (let i = 0; i < 5; i += 1) await putMarker(db, { kind: RECEIPT_TRY_KIND, subjectId: r.subject_id, seq: i, value: 'crashed' });
      }
      expect(await w.sweeper().sweep(at(20))).toMatchObject({ receiptFallbacks: 2 });
      expect(texts(w).map((n) => n.data['amount'])).toEqual(['$2.22', '$1.11']); // the page is 200 and cannot be shrunk here: the order the receipts are taken in is the order the SMS go out
    });

    it('a device read that throws, and a clear that throws, are each swallowed: the SMS still goes once and the receipt is answered', async () => {
      for (const failing of ['listDevices', 'clearPushTokenIf'] as const) {
        const { w, s } = await failedReceipt('DeviceNotRegistered');
        const broken: PerDiemNoticesDeps['identity'] = {
          findUser: (p) => w.identity.findUser(p),
          listDevices: failing === 'listDevices' ? async () => { throw new Error('store down'); } : (p) => w.identity.listDevices(p),
          clearPushTokenIf: failing === 'clearPushTokenIf' ? async () => { throw new Error('store down'); } : (p, d, t) => w.identity.clearPushTokenIf(p, d, t),
        };
        expect(await w.sweeper(w.bank, projection, db, notifierOf(new NotifyService(w.sms, new PostgresPreferenceStore(db), () => NOW), w.sms), broken).sweep(at(20))).toMatchObject({ tokensCleared: 0, receiptFallbacks: 1, failed: 0 });
        expect(texts(w)).toHaveLength(1);
        expect(await tokenOf(w, s.party)).toEqual([TOKEN]); // not cleared: tried and cleared on a later notice
        expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toEqual([expect.objectContaining({ seq: 1, value: 'fallback' })]);
        expect(smsOf((await runAgain(w, 30)).sms2)).toHaveLength(0);
        expect(texts(w)).toHaveLength(1);
      }
    });
  });

  it('R8 (try marker) two overlapping runs over the same receipt, with separate NotifyService and adapter objects, write one try marker and one done marker', async () => {
    const w = world();
    w.sms.queuePush = true;
    const other = w.independent();
    other.sms2.queuePush = true;
    other.sms2.receipt = 'ok';
    w.sms.receipt = 'ok';
    const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen }] });
    w.bank.credit(s.accountRef, USD(2500n));
    await w.sweeper().sweep(NOW);
    await receiptAt(s.party, NOW);
    const [a, b] = await Promise.all([w.sweeper().sweep(at(20)), other.sweeper().sweep(at(20))]);
    expect(a.receiptExpired + b.receiptExpired).toBe(0);
    expect(await ofKind(s.party, RECEIPT_TRY_KIND)).toEqual([expect.objectContaining({ seq: 0 })]); // one run won attempt 0
    expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toHaveLength(1);
    expect(texts(w)).toHaveLength(0);
    expect(other.sms2.sent.filter((n) => n.channel === 'sms')).toHaveLength(0);
    // A later run reads nothing.
    await w.sweeper().sweep(at(30));
    expect(await ofKind(s.party, RECEIPT_TRY_KIND)).toHaveLength(1);
  });

  it('a run that won an attempt and crashed before the done marker leaves the receipt for the next attempt number', async () => {
    const w = world();
    w.sms.queuePush = true;
    w.sms.receipt = 'ok';
    const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen }] });
    w.bank.credit(s.accountRef, USD(2500n));
    await w.sweeper().sweep(NOW);
    await receiptAt(s.party, NOW);
    const receipt = (await ofKind(s.party, RECEIPT_MARKER_KIND))[0]!;
    await putMarker(db, { kind: RECEIPT_TRY_KIND, subjectId: receipt.subject_id, seq: 0, value: 'crashed' }); // attempt 0 was won by a run that died
    await w.sweeper().sweep(at(20));
    expect((await ofKind(s.party, RECEIPT_TRY_KIND)).map((r) => r.seq)).toEqual([0, 1]);
    expect(await ofKind(s.party, RECEIPT_DONE_KIND)).toHaveLength(1);
  });
});

async function collect(bank: MemberAccountPort, accountRef: string): Promise<MemberAccountTransaction[]> {
  const out: MemberAccountTransaction[] = [];
  for await (const r of bank.transactions({ accountRef, from: '2026-12-01T00:00:00Z', to: '2026-12-31T00:00:00Z' })) out.push(r);
  return out;
}

describe('T-1846: a per-diem notice is in the member\'s language (REQ-NOT-001)', () => {
  const TOKEN = 'ExponentPushToken[lang]';
  const seen = '2026-12-06T00:00:00Z';
  const chose = (partyId: string, language: 'en' | 'he') => new PostgresPreferenceStore(db).set(partyId, { language }, NOW);
  const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
  /** `db` whose read of the language fails or never answers; `asked` counts the reads. */
  const languageRead = (how: 'counted' | 'fails' | 'hangs') => {
    const asked = { count: 0 };
    const database: Database = {
      transaction: (fn) => db.transaction(fn),
      query: <R>(text: string, params?: readonly unknown[]) => {
        if (!text.includes('legal.consent')) return db.query<R>(text, params);
        asked.count += 1;
        if (how === 'fails') return Promise.reject(new Error('connection lost'));
        return how === 'hangs' ? new Promise<never>(() => undefined) : db.query<R>(text, params);
      },
    };
    return { asked, database };
  };
  const told = (w: ReturnType<typeof world>, to: string) => w.sms.sent.filter((n) => n.to === to).map((n) => [n.template, n.locale]).sort();

  describe.each([{ source: 'the bank listing', projection: false }, { source: 'the projection', projection: true }])('on $source', ({ projection }) => {
    /** A Hebrew member by push, one by SMS and one with no choice, each with a debit and a credit. */
    const three = async () => {
      const w = world({ projection });
      const members = [await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen }] }), await w.student(), await w.student()];
      await chose(members[0]!.party, 'he');
      await chose(members[1]!.party, 'he');
      for (const s of members) {
        w.bank.credit(s.accountRef, USD(700n));
        await w.bank.move({ fromRef: s.accountRef, toRef: w.homeRef, amount: USD(200n), memo: 'm' }, `lang-move:${s.enrolment}`);
        if (projection) await w.ingest(s);
      }
      return { w, push: members[0]!, he: members[1]!, en: members[2]! };
    };

    it('debit and credit use the member\'s language', async () => {
      const { w, push, he, en } = await three();
      await w.sweeper().sweep(NOW);
      const both = (locale: string) => [[CREDIT_TEMPLATE, locale], [DEBIT_TEMPLATE, locale]];
      expect(told(w, TOKEN)).toEqual(both('he'));
      expect(told(w, he.phone!)).toEqual(both('he'));
      expect(told(w, en.phone!)).toEqual(both('en'));
      expect(told(w, push.phone!)).toEqual([]);
    });

    it('a run over many members makes one language query', async () => {
      const { w } = await three();
      const { asked, database } = languageRead('counted');
      expect((await w.sweeper(w.bank, projection, database).sweep(NOW)).sent).toBe(6);
      expect(asked.count).toBe(1);
      // Nothing left to tell: nothing is read.
      await w.sweeper(w.bank, projection, database).sweep(later(5));
      expect(asked.count).toBe(1);
    });

    it.each(['fails', 'hangs'] as const)('a language read that %s sends every notice in English in the same run', async (how) => {
      const { w, he } = await three();
      const { asked, database } = languageRead(how);
      expect((await w.sweeper(w.bank, projection, database).sweep(NOW)).sent).toBe(6);
      expect(told(w, he.phone!)).toEqual([[CREDIT_TEMPLATE, 'en'], [DEBIT_TEMPLATE, 'en']]);
      expect(asked.count).toBe(1);
    });
  });

  // No plan is stored for a row left unmarked, so the run that sends it reads the language again; the key does not name the language.
  describe.each([{ source: 'the bank listing', projection: false }, { source: 'the projection', projection: true }])('a row left unmarked, on $source', ({ projection }) => {
    const oneRow = async (notifyAt?: () => Date) => {
      const w = world({ projection, ...(notifyAt ? { notifyAt } : {}) });
      const s = await w.student();
      await chose(s.party, 'en');
      w.bank.credit(s.accountRef, USD(100n));
      if (projection) await w.ingest(s);
      return { w, s };
    };
    /** The key of the row's SMS, as the bank path or the projection path names it. */
    const keyOf = async (w: ReturnType<typeof world>, s: { accountRef: string; enrolment: string }) => {
      if (!projection) return noticeKey(noticeHash(w.provider, (await collect(w.bank, s.accountRef))[0]!.transactionRef));
      const r = await db.query<{ id: string }>('select e.id from ledger.projection_entry e join ledger.projection_account a on a.id = e.account_id where a.subject_id = $1', [s.enrolment]);
      return noticeKey(entryNoticeHash(r.rows[0]!.id));
    };

    it('a notice whose send threw is sent once by a later run, in the language of that moment, under the same key', async () => {
      const { w, s } = await oneRow();
      w.sms.failNext = 1;
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, failed: 1 });
      await chose(s.party, 'he');
      expect((await w.sweeper().sweep(later(5))).sent).toBe(1);
      expect((await w.sweeper().sweep(later(10))).sent).toBe(0);
      expect(told(w, s.phone!)).toEqual([[CREDIT_TEMPLATE, 'he']]);
      const key = await keyOf(w, s);
      expect(w.sms.smsKeys).toEqual([key, key]);
    });

    it('a deferred notice is sent once by a later run, in the language of that moment, under the same key', async () => {
      let at = new Date('2026-12-07T21:30:00Z'); // 23:30 in Asia/Jerusalem
      const { w, s } = await oneRow(() => at);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, deferred: 1 });
      await chose(s.party, 'he');
      at = new Date('2026-12-08T06:00:00Z'); // 08:00, quiet hours over
      expect((await w.sweeper().sweep(NOW)).sent).toBe(1);
      expect((await w.sweeper().sweep(NOW)).sent).toBe(0);
      expect(told(w, s.phone!)).toEqual([[CREDIT_TEMPLATE, 'he']]);
      expect(w.sms.smsKeys).toEqual([await keyOf(w, s)]);
    });
  });

  it('a retried notice keeps its text', async () => {
    const w = world();
    w.sms.queuePush = true;
    const s = await w.student({ devices: [{ token: TOKEN, lastSeenAt: seen }] });
    await chose(s.party, 'he');
    w.bank.credit(s.accountRef, USD(2500n));
    await w.sweeper().sweep(NOW);
    await chose(s.party, 'en');
    w.sms.receipt = 'DeviceNotRegistered';
    const { asked, database } = languageRead('counted');
    const run = await w.sweeper(w.bank, false, database).sweep(await receiptDue(s.party));
    expect(run.receiptFallbacks).toBe(1);
    expect(told(w, s.phone!)).toEqual([[CREDIT_TEMPLATE, 'he']]);
    expect(asked.count).toBe(0);
  });

  /** The first moment the sweep reads this member's receipt: the marker's time is the database's clock. */
  const receiptDue = async (party: string) => {
    const r = await db.query<{ created_at: string | Date }>('select created_at from ops.workflow_marker where kind = $1 and value like $2', [RECEIPT_MARKER_KIND, `%${party}%`]);
    return new Date(new Date(r.rows[0]!.created_at).getTime() + RECEIPT_MIN_AGE_MS + 1000);
  };

  it('a receipt that holds an unknown language is told in the member\'s current language', async () => {
    const w = world();
    const s = await w.student();
    await chose(s.party, 'he');
    const h = noticeHash(w.provider, 'unknown-language');
    const value = JSON.stringify({ messageId: 'm-unknown', deviceId: 'dev-0', partyId: s.party, tokenHash: 'x', amount: '100', currency: 'USD', template: CREDIT_TEMPLATE, locale: 'fr' });
    await putMarker(db, { kind: RECEIPT_MARKER_KIND, subjectId: noticeSubjectId(h), value, claim: h });
    await putMarker(db, { kind: RECEIPT_FAILED_KIND, subjectId: noticeSubjectId(h), value: 'PROVIDER_UNAVAILABLE' });
    expect((await w.sweeper().sweep(NOW)).receiptFallbacks).toBe(1);
    expect(told(w, s.phone!)).toEqual([[CREDIT_TEMPLATE, 'he']]);
  });

  it('a receipt that holds no language is told in the member\'s language of that moment, read once for all of them', async () => {
    const w = world();
    const members = [await w.student(), await w.student()];
    for (const [i, s] of members.entries()) {
      await chose(s.party, 'he');
      const h = noticeHash(w.provider, `no-language-${i}`);
      const value = JSON.stringify({ messageId: `m-${i}`, deviceId: 'dev-0', partyId: s.party, tokenHash: 'x', amount: '100', currency: 'USD', template: CREDIT_TEMPLATE });
      await putMarker(db, { kind: RECEIPT_MARKER_KIND, subjectId: noticeSubjectId(h), value, claim: h });
      await putMarker(db, { kind: RECEIPT_FAILED_KIND, subjectId: noticeSubjectId(h), value: 'PROVIDER_UNAVAILABLE' });
    }
    const { asked, database } = languageRead('counted');
    await w.sweeper(w.bank, false, database).sweep(NOW);
    for (const s of members) expect(told(w, s.phone!)).toEqual([[CREDIT_TEMPLATE, 'he']]);
    expect(asked.count).toBe(1);
  });
});

describe('T-1848: a per-diem notice carries the amount as text (REQ-NOT-001)', () => {
  const chose = (partyId: string, language: 'en' | 'he') => new PostgresPreferenceStore(db).set(partyId, { language }, new Date());
  const text = { en: ['$1,234.50', '$12.34'], he: ['\u20671,234.50\u00a0$\u2069', '\u206712.34\u00a0$\u2069'] } as const;
  const told = (w: ReturnType<typeof world>, to: string) => w.sms.sent.filter((n) => n.to === to).map((n) => [n.template, n.data]).sort();

  describe.each([{ source: 'the bank listing', projection: false }, { source: 'the projection', projection: true }])('on $source', ({ projection }) => {
    it.each(['en', 'he'] as const)('the text carries the formatted amount and no minor units, by push and by SMS (%s)', async (language) => {
      const w = world({ projection });
      const token = `ExponentPushToken[amount-${language}-${projection}]`;
      const members = [await w.student(), await w.student({ devices: [{ token, lastSeenAt: T0 }] })];
      for (const [i, s] of members.entries()) {
        await chose(s.party, language);
        w.bank.credit(s.accountRef, USD(123_450n));
        await w.bank.move({ fromRef: s.accountRef, toRef: w.homeRef, amount: USD(1_234n), memo: 'm' }, `amount-move-${i}`);
        if (projection) await w.ingest(s);
      }
      expect((await w.sweeper().sweep(NOW)).sent).toBe(4);
      const both = [[CREDIT_TEMPLATE, { amount: text[language][0] }], [DEBIT_TEMPLATE, { amount: text[language][1] }]];
      expect(told(w, members[0]!.phone!)).toEqual(both);
      expect(told(w, token)).toEqual(both);
    });
  });

  it('a row whose amount cannot be told fails alone: the rows beside it are told and it stays for a later run', async () => {
    const w = world();
    const s = await w.student();
    w.bank.credit(s.accountRef, USD(700n));
    w.bank.credit(s.accountRef, USD(900n));
    const all = w.bank.transactions.bind(w.bank);
    let first = true;
    w.bank.transactions = async function* (input) {
      for await (const row of all(input)) {
        yield first ? { ...row, amount: USD(-700n) } : row;
        first = false;
      }
    };
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ scanned: 2, sent: 1, failed: 1, unavailable: 0 });
    expect(told(w, s.phone!)).toEqual([[CREDIT_TEMPLATE, { amount: '$9.00' }]]);
    w.bank.transactions = all;
    expect(await w.sweeper().sweep(new Date(NOW.getTime() + 5 * 60_000))).toMatchObject({ sent: 1, failed: 0 });
  });

  /** A receipt whose SMS is owed, stored as the sweep stores it: minor units and a currency. */
  const owed = async (w: ReturnType<typeof world>, party: string, stored: Record<string, unknown>) => {
    const h = noticeHash(w.provider, `owed-${JSON.stringify(stored)}`);
    const value = JSON.stringify({ messageId: 'm-owed', deviceId: 'dev-0', partyId: party, tokenHash: 'x', amount: '123450', currency: 'USD', template: CREDIT_TEMPLATE, ...stored });
    await putMarker(db, { kind: RECEIPT_MARKER_KIND, subjectId: noticeSubjectId(h), value, claim: h });
    await putMarker(db, { kind: RECEIPT_FAILED_KIND, subjectId: noticeSubjectId(h), value: 'PROVIDER_UNAVAILABLE' });
  };

  it.each([['en', { locale: 'en' }], ['he', { locale: 'he' }], ['he', {}]] as const)('a stored receipt, of any age, goes out readable (%s, %j)', async (language, stored) => {
    const w = world();
    const s = await w.student();
    await chose(s.party, 'he');
    await owed(w, s.party, stored);
    expect((await w.sweeper().sweep(NOW)).receiptFallbacks).toBe(1);
    expect(told(w, s.phone!)).toEqual([[CREDIT_TEMPLATE, { amount: text[language][0] }]]);
  });

  it('a stored receipt in a currency that is not ours is answered and sends nothing', async () => {
    const w = world();
    const s = await w.student();
    await owed(w, s.party, { currency: 'EUR' });
    expect(await w.sweeper().sweep(NOW)).toMatchObject({ receiptFallbacks: 0, failed: 0 });
    expect(w.sms.sent).toEqual([]);
    const done = await db.query<{ value: string }>('select d.value from ops.workflow_marker d join ops.workflow_marker r on r.subject_id = d.subject_id and r.kind = $2 where d.kind = $1 and r.value like $3', [RECEIPT_DONE_KIND, RECEIPT_MARKER_KIND, `%${s.party}%`]);
    expect(done.rows).toEqual([{ value: 'unreadable' }]);
  });
});

describe('TST-NOT-001 TST-WAL-002 per-diem notices: a send with no answer waits before the next try (T-2152)', () => {
  const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

  describe.each([{ source: 'the bank listing', projection: false }, { source: 'the projection', projection: true }])('on $source', ({ projection }) => {
    /** A student with one row, told by push (which quiet hours never hold back). */
    const oneRow = async () => {
      const w = world({ projection });
      const s = await w.student({ devices: [{ token: 'ExponentPushToken[waits]', lastSeenAt: T0 }] });
      w.bank.credit(s.accountRef, USD(2500n));
      if (projection) await w.ingest(s);
      return { w, s };
    };
    /** A sweep every 5 minutes from NOW, past the 48 hour lookback: the minutes at which the channel was asked, and the notices sent. */
    const everyFiveMinutes = async (w: ReturnType<typeof world>, answersFrom = Number.POSITIVE_INFINITY) => {
      const asked: number[] = [];
      let sent = 0;
      for (let minute = 0; minute <= 50 * 60; minute += 5) {
        w.sms.failNext = minute < answersFrom ? 1_000 : 0;
        const before = w.sms.attempts;
        sent += (await w.sweeper().sweep(later(minute))).sent;
        for (let i = before; i < w.sms.attempts; i += 1) asked.push(minute);
      }
      return { asked, sent };
    };

    it('a channel that throws for 48 hours is asked after 5, 15 and 60 minutes and then every 4 hours, the last time inside the lookback', async () => {
      const { w } = await oneRow();
      const { asked, sent } = await everyFiveMinutes(w);
      expect(sent).toBe(0);
      expect(asked).toEqual([0, 5, 20, 80, ...Array.from({ length: 11 }, (_, i) => 80 + 240 * (i + 1))]);
      expect(asked.length).toBeLessThanOrEqual(16);
      // The row was posted 30 minutes before NOW.
      expect(asked.at(-1)).toBeLessThanOrEqual(48 * 60 - 30);
      expect(asked.at(-1)).toBeGreaterThan(44 * 60 - 30);
    }, 120_000);

    it('a channel that answers after 2 hours gets one notice', async () => {
      const { w } = await oneRow();
      const { asked, sent } = await everyFiveMinutes(w, 120);
      expect(asked).toEqual([0, 5, 20, 80, 320]);
      expect(sent).toBe(1);
      expect(w.sms.sent).toHaveLength(1);
    }, 120_000);

    it('a hundred waiting rows do not hold a fresh one, and the run says how many wait', async () => {
      const w = world({ projection, entryPage: 100 });
      const s = await w.student();
      for (let i = 0; i < 100; i += 1) w.bank.credit(s.accountRef, USD(BigInt(100 + i)));
      if (projection) await w.ingest(s);
      w.sms.failNext = 100;
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 0, failed: 100 });
      w.bank.credit(s.accountRef, USD(9n));
      if (projection) await w.ingest(s);
      expect(await w.sweeper().sweep(NOW)).toMatchObject({ sent: 1, failed: 0, waiting: 100 });
      expect(w.sms.sent.map((n) => n.data['amount'])).toEqual(['$0.09']);
      expect(w.sms.attempts).toBe(101);
    }, 120_000);
  });

  it('on the projection, a row that is due is read ahead of waiting rows with fewer tries than it has', async () => {
    const w = world({ projection: true, entryPage: 3 });
    const s = await w.student();
    w.sms.poison = new Set(['$0.01', '$0.02', '$0.03', '$0.04', '$0.05', '$0.06']);
    w.bank.credit(s.accountRef, USD(1n));
    await w.ingest(s);
    // Three tries; the fourth is due 60 minutes after the third.
    for (const minute of [0, 5, 20]) expect(await w.sweeper().sweep(later(minute))).toMatchObject({ failed: 1 });
    for (const a of [2n, 3n, 4n, 5n, 6n]) w.bank.credit(s.accountRef, USD(a));
    await w.ingest(s);
    expect(await w.sweeper().sweep(later(78))).toMatchObject({ failed: 3, waiting: 1 });
    expect(await w.sweeper().sweep(later(79))).toMatchObject({ failed: 2, waiting: 4 });
    w.sms.poison.delete('$0.01');
    expect(await w.sweeper().sweep(later(80))).toMatchObject({ scanned: 1, sent: 1, failed: 0, waiting: 5 });
    expect(w.sms.sent.map((n) => n.data['amount'])).toEqual(['$0.01']);
  });
});
