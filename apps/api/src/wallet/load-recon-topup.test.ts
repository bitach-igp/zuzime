// TST-LED-004, TST-WAL-016 (T-2090): the nightly hosted-load reconciliation of loads on the per-diem rail. PGlite with the real schema, a scripted
// funding vendor, and top-ups sent by the real `topUpPerDiem` against the MemberAccountSimulator. A state no code path makes is seeded in SQL.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { money, uuidv7, type Money } from '@zuz/domain';
import { fixedClock, MemberAccountSimulator, type AdvanceableClock, type FundingPort, type Load as VendorLoad } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import { returnedCaseKey } from './load-cases.ts';
import { HostedLoadRecon, RECON_STUCK_AFTER_MS, RECON_TOPUP_GRACE_MS } from './load-recon.ts';
import { LoadService } from './loads.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { TopUpEnds } from './per-diem-topup-end.ts';
import { PER_DIEM_RAIL, RAIL_MARKER, SEND_MARKER, topUpCaseKey, topUpKey, topUpPerDiem } from './per-diem-topup.ts';

const NOW = new Date('2026-12-28T03:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const usd = (minor: bigint) => money(minor, 'USD');
const GROSS = usd(2_500n);
const PROVIDER = 'simulator';

let db: TestDatabase;
let app: App;
let loads: LoadService;
const bank = new MemberAccountSimulator();
let vendor: Map<string, VendorLoad>;
let asked: string[];
let seq = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true });
  app = createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags });
  const s = app.services;
  loads = new LoadService({ db, port: host.simulators.funding, ledger: s.ledger, accounts: s.accounts, transfers: s.transfers, memberships: s.memberships, flags, provider: 'crowded' });
}, 60_000);
afterAll(async () => db.close());
beforeEach(async () => {
  await db.query(`update ops.transfer set state = 'failed', failure_code = 'SEED', updated_at = '2000-01-01T00:00:00Z'`);
  await db.query('delete from ops.case');
  vendor = new Map();
  asked = [];
});

const recon = () => new HostedLoadRecon({
  db, loads, transfers: app.services.transfers, provider: 'crowded', market: 'US', clock: () => NOW, sleep: async () => undefined,
  port: () => ({ getLoad: async (id: string) => (asked.push(id), vendor.get(id)!) }) as unknown as FundingPort,
});
/** One night; a second one is the next day's run. */
const night = (days = 0) => recon().run(new Date(NOW.getTime() + days * DAY));

interface Rail { id: string; key: string; loadId: string; party: string; institution: string; home: string; account: string }
interface Fee { minor: bigint; covered: boolean }
const says = (r: Pick<Rail, 'loadId'>, status: VendorLoad['status'], o: { fee?: Fee; ids?: string[]; method?: 'card' | 'ach'; holdUntil?: string } = {}) =>
  void vendor.set(r.loadId, {
    loadId: r.loadId, method: o.method ?? 'card', amount: GROSS, status, ...(o.holdUntil ? { holdUntil: o.holdUntil } : {}),
    metadata: { livePaymentIds: (o.ids ?? ['x:1:a']).join(','), ...(o.fee ? { feeMinor: o.fee.minor.toString(), feeCovered: String(o.fee.covered) } : {}) },
  });

/** A member with a funded home and a rail load of USD 25.00 that the vendor reads paid, its hold date `heldFor` ago: `pending` since then, or never released (`held`). */
async function rail(o: { heldFor?: number; held?: boolean; rail?: boolean; method?: 'card' | 'ach'; fee?: Fee } = {}): Promise<Rail> {
  const [party, enrolment, institution, home, key, loadId] = [uuidv7(), uuidv7(), uuidv7(), `h:t${randomBytes(6).toString('hex')}`, `rail-load-${uuidv7()}`, `ld_${++seq}`];
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [party, randomBytes(32), randomBytes(16), NOW]);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institution]);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, party]);
  const opened = await bank.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Noa', lastName: 'Example', email: 'noa@example.test', mobile: '+14155550100' } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  bank.fundHome(home, usd(10_000n));
  const { transfers } = app.services;
  const t = await transfers.create({ idempotencyKey: key, kind: 'load', fromPartyId: party, toPartyId: party, amount: GROSS }, NOW);
  if (o.rail !== false) await putMarker(db, { kind: RAIL_MARKER, subjectId: t.id, value: PER_DIEM_RAIL });
  await putMarker(db, { kind: 'load_hosted_enrolment', subjectId: t.id, value: enrolment });
  const due = ago(o.heldFor ?? 0);
  await transfers.apply(t.id, 'submit', due);
  await transfers.apply(t.id, 'hold', due, { holdReleasesAt: due });
  // The release clears the hold date and stamps the row.
  if (!o.held) await transfers.apply(t.id, 'release_hold', due);
  await linkRef(db, { entityType: 'transfer', entityId: t.id, provider: 'crowded', externalId: loadId });
  const r = { id: t.id, key, loadId, party, institution, home, account: opened.accountRef };
  says(r, 'succeeded', { ...(o.method ? { method: o.method } : {}), ...(o.fee ? { fee: o.fee } : {}) });
  return r;
}
/** The real top-up; the load settles with it, as T-2087 has it. */
async function toppedUp(r: Rail, net: Money = GROSS): Promise<string> {
  const flags = new StaticFlags(undefined, { 'wallet.perDiem': true, 'wallet.perDiemLoads': true });
  const out = await topUpPerDiem({ db, flags, transfers: app.services.transfers, port: bank, provider: PROVIDER, homeOf: async () => r.home }, { load: r, net }, NOW);
  expect(out.status).toBe('settled');
  await app.services.transfers.apply(r.id, 'settle', NOW);
  return out.transferId!;
}
/** An attempt written straight to the tables, for what the top-up itself refuses to make. No `state`: the marker alone. */
async function attempt(r: Rail, n: number, o: { state?: TransferState; amount?: Money; marker?: boolean } = {}): Promise<string | undefined> {
  const amount = o.amount ?? GROSS;
  if (o.marker !== false) await putMarker(db, { kind: SEND_MARKER, subjectId: r.id, seq: n, value: `${amount.minor}:0123456789abcdef` });
  if (!o.state) return undefined;
  const t = await app.services.transfers.create({ idempotencyKey: topUpKey(r.id, n), kind: 'topup', toPartyId: r.party, amount }, NOW);
  await db.query('update ops.transfer set state = $2 where id = $1', [t.id, o.state]);
  return t.id;
}
const journal = (o: { key: string; transferId?: string }) =>
  db.query(`insert into ledger.journal (id, idempotency_key, kind, transfer_id, effective_at) values ($1, $2, 'load', $3, $4)`, [uuidv7(), o.key, o.transferId ?? null, NOW]);
const caseRow = (kind: string, dedupeKey: string, status = 'open') =>
  db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, $3, 'high', $4, '{}', $5)`, [uuidv7(), kind, dedupeKey, status, NOW]);
const found = async () => (await db.query<{ kind: string; severity: string; payload: Record<string, unknown> }>(`select kind, severity, payload from ops.case where dedupe_key like 'hosted-load-recon:%' order by payload->>'reason'`)).rows;
const reasons = async (r: Rail) => (await found()).filter((c) => c.payload['transferId'] === r.id).map((c) => c.payload['reason']);
const allCases = async () => (await db.query<{ n: number }>('select count(*)::int as n from ops.case')).rows[0]!.n;

describe('a rail load that is right (T-2090, TST-LED-004)', () => {
  it('a card load and an ACH load, each topped up once and settled, open nothing, and each is read once', async () => {
    const card = await rail({ heldFor: 3 * DAY, fee: { minor: 75n, covered: true } });
    const ach = await rail({ heldFor: 3 * DAY, method: 'ach', fee: { minor: 100n, covered: false } });
    await toppedUp(card);
    await toppedUp(ach, usd(2_400n));
    expect(await night()).toMatchObject({ read: 2, clean: 2, breaks: {}, paymentCases: 0, errors: [], caseWriteFailed: false });
    expect(await allCases()).toBe(0);
    expect(asked.sort()).toEqual([card.loadId, ach.loadId].sort());
  });

  it('a load refused first and paid by its second attempt opens nothing', async () => {
    const r = await rail({ heldFor: 3 * DAY });
    await attempt(r, 1, { state: 'failed' });
    await attempt(r, 2, { state: 'settled' });
    await night();
    expect(await reasons(r)).toEqual([]);
  });
});

describe('topup_missing', () => {
  it.each([false, true])('opens nothing up to 24 hours past the hold date, then one high case, and no other the next night (never released: %s)', async (held) => {
    const r = await rail({ heldFor: RECON_TOPUP_GRACE_MS, held });
    await attempt(r, 1, { state: 'submitted' });
    const waiting = await rail({ heldFor: -2 * DAY, held: true });
    says(waiting, 'on_hold', { method: 'ach', holdUntil: ago(-2 * DAY).toISOString() });
    expect(await night()).toMatchObject({ clean: 2, breaks: {} });
    expect(await allCases()).toBe(0);
    await db.query(`update ops.transfer set ${held ? 'hold_releases_at' : 'updated_at'} = $2 where id = $1`, [r.id, ago(RECON_TOPUP_GRACE_MS + 1)]);
    expect(await night()).toMatchObject({ clean: 1, breaks: { topup_missing: 1 } });
    const rows = await found();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'recon_break', severity: 'high', payload: { provider: 'crowded', externalId: r.loadId, transferId: r.id, state: held ? 'pending_hold' : 'pending', vendorStatus: 'succeeded', attempts: [1], amount: { minor: '2500', currency: 'USD' } } });
    expect((await night(1)).breaks).toEqual({});
    expect(await reasons(r)).toEqual(['topup_missing']);
  });

  it('is quiet while the stuck case is open or investigating, and opens once that is decided with nothing sent', async () => {
    const r = await rail({ heldFor: 5 * DAY });
    await caseRow('per_diem_topup_stuck', topUpCaseKey(r.id));
    for (const status of ['open', 'investigating']) {
      await db.query('update ops.case set status = $2 where dedupe_key = $1', [topUpCaseKey(r.id), status]);
      await night();
      expect(await reasons(r), status).toEqual([]);
    }
    await db.query(`update ops.case set status = 'dismissed' where dedupe_key = $1`, [topUpCaseKey(r.id)]);
    await night();
    expect(await reasons(r)).toEqual(['topup_missing']);
  });

  it('counts a load still `submitted` from its last change, and does not call it paid_not_booked', async () => {
    const r = await rail();
    await db.query(`update ops.transfer set state = 'submitted', hold_releases_at = null, updated_at = $2 where id = $1`, [r.id, ago(3 * HOUR)]);
    await night();
    expect(await reasons(r)).toEqual([]);
    await db.query('update ops.transfer set updated_at = $2 where id = $1', [r.id, ago(25 * HOUR)]);
    await night();
    expect(await reasons(r)).toEqual(['topup_missing']);
  });

  it('waits for the hold date the vendor gives where we stored none', async () => {
    const r = await rail();
    await db.query(`update ops.transfer set state = 'submitted', hold_releases_at = null, updated_at = $2 where id = $1`, [r.id, ago(5 * DAY)]);
    says(r, 'on_hold', { method: 'ach', holdUntil: ago(-DAY).toISOString() });
    await night();
    expect(await reasons(r)).toEqual([]);
    says(r, 'on_hold', { method: 'ach', holdUntil: ago(2 * DAY).toISOString() });
    await night();
    expect(await reasons(r)).toEqual(['topup_missing']);
  });

  it('leaves a payment on a failed load to its own case, decided or not', async () => {
    const r = await rail({ heldFor: 5 * DAY });
    await db.query(`update ops.transfer set state = 'failed', failure_code = 'RETURNED' where id = $1`, [r.id]);
    expect(await night()).toMatchObject({ paymentCases: 1, breaks: {} });
    await db.query(`update ops.case set status = 'resolved'`);
    await night();
    expect(await reasons(r)).toEqual([]);
  });
});

/** Two finance members over a load whose stuck case was dismissed: proposed, and approved too unless `left` says how it was left (T-2381). */
async function ended(r: Rail, outcome: 'paid_by_hand' | 'payer_repaid', left?: 'open' | 'rejected' | 'expired'): Promise<string> {
  const approvals = new ApprovalService(db);
  const ends = new TopUpEnds({ db, approvals, audit: new AuditService(db), transfers: app.services.transfers });
  const [first, second] = [0, 1].map(() => ({ partyId: uuidv7(), subject: uuidv7(), role: 'finance' }));
  await caseRow('per_diem_topup_stuck', topUpCaseKey(r.id), 'dismissed');
  await db.query('update ops.case set decided_at = $2 where dedupe_key = $1', [topUpCaseKey(r.id), ago(HOUR)]);
  const p = await ends.propose(r.id, { outcome, reference: 'BNK 5678', paidOn: '2026-12-27' }, `end-${uuidv7()}`, first!, NOW);
  if (!left) await ends.approve(r.id, p.id, second!, NOW);
  if (left === 'rejected') await ends.reject(r.id, p.id, 'not at the bank', second!, NOW);
  if (left === 'expired') await approvals.expire(p.id, new Date(NOW.getTime() + 30 * DAY));
  return p.id;
}

describe('a load that finance ended (T-2394, TST-WAL-016)', () => {
  it('ended as paid by hand, past the grace, opens nothing', async () => {
    const r = await rail({ heldFor: 5 * DAY });
    await ended(r, 'paid_by_hand');
    expect(await night(2)).toMatchObject({ read: 1, clean: 1, breaks: {}, paymentCases: 0, errors: [] });
    expect(await reasons(r)).toEqual([]);
  });

  it.each(['open', 'rejected', 'expired'] as const)('a proposal that is %s changes nothing: topup_missing opens', async (left) => {
    const r = await rail({ heldFor: 5 * DAY });
    await ended(r, 'paid_by_hand', left);
    expect((await night()).breaks).toEqual({ topup_missing: 1 });
  });

  it.each(['paid_by_hand', 'payer_repaid'] as const)('ended as %s, a topup_missing that was already open is resolved with the load', async (outcome) => {
    const r = await rail({ heldFor: 5 * DAY });
    await night();
    expect(await reasons(r)).toEqual(['topup_missing']);
    await ended(r, outcome);
    const cases = await db.query<{ status: string; resolution: string | null }>(`select status, resolution from ops.case where dedupe_key like 'hosted-load-recon:topup_missing:%'`);
    expect(cases.rows).toEqual([{ status: 'resolved', resolution: expect.stringContaining(outcome) }]);
  });

  it('ended as repaid and still read paid opens load_paid_after_failure with what finance recorded', async () => {
    const r = await rail({ heldFor: 5 * DAY });
    const approvalId = await ended(r, 'payer_repaid');
    expect(await night(2)).toMatchObject({ paymentCases: 1, breaks: {} });
    const cases = await db.query<{ payload: Record<string, unknown> }>(`select payload from ops.case where kind = 'load_paid_after_failure'`);
    expect(cases.rows.map((c) => c.payload['repaid'])).toEqual([{ approvalId, reference: 'BNK 5678', paidOn: '2026-12-27' }]);
  });
});

describe('topup_without_payment', () => {
  it.each(['failed', 'processing'] as const)('opens one case for a settled top-up whose load reads %s, and none once the return has its case', async (status) => {
    const [r, told] = [await rail({ heldFor: 3 * DAY }), await rail({ heldFor: 3 * DAY })];
    const topUp = await toppedUp(r);
    await toppedUp(told);
    for (const x of [r, told]) says(x, status, { ids: [] });
    await caseRow('load_returned_after_release', returnedCaseKey(told.id), 'resolved');
    expect((await night()).breaks).toEqual({ topup_without_payment: 1 });
    await night(1);
    expect([await reasons(r), await reasons(told)]).toEqual([['topup_without_payment'], []]);
    expect((await found())[0]!.payload).toMatchObject({ vendorStatus: status, topupTransferIds: [topUp] });
  });
});

describe('topup_twice', () => {
  it.each<[string, Parameters<typeof attempt>[2]]>([['settled', { state: 'settled' }], ['submitted', { state: 'submitted' }], ['a marker with no transfer yet', {}], ['settled with no marker', { state: 'settled', marker: false }]])(
    'opens one case when a settled attempt has a second one: %s', async (_name, second) => {
      const r = await rail({ heldFor: 3 * DAY });
      await attempt(r, 1, { state: 'settled' });
      await attempt(r, 2, second);
      expect((await night()).breaks).toEqual({ topup_twice: 1 });
      await night(1);
      expect(await reasons(r)).toEqual(['topup_twice']);
      expect((await found())[0]!.payload).toMatchObject({ attempts: [1, 2] });
    });
});

describe('topup_amount', () => {
  const cases: [string, Money, Fee | undefined, boolean][] = [
    ['the whole load, fee covered', usd(2_500n), { minor: 100n, covered: true }, false],
    ['the load less the fee, fee covered', usd(2_400n), { minor: 100n, covered: true }, true],
    ['the load less the fee, not covered', usd(2_400n), { minor: 100n, covered: false }, false],
    ['the whole load, fee not covered', usd(2_500n), { minor: 100n, covered: false }, true],
    ['one cent off', usd(2_401n), { minor: 100n, covered: false }, true],
    ['less than the load, no fee reported', usd(2_400n), undefined, true],
    ['another currency', money(2_500n, 'ILS'), undefined, true],
  ];
  it.each(cases)('%s', async (_name, amount, fee, broken) => {
    const r = await rail({ heldFor: 3 * DAY, ...(fee ? { fee } : {}) });
    const id = await attempt(r, 1, { state: 'settled', amount });
    expect(Object.entries((await night()).breaks)).toEqual(broken ? [['topup_amount', 1]] : []);
    await night(1);
    expect(await reasons(r)).toEqual(broken ? ['topup_amount'] : []);
    if (!broken) return;
    const p = (await found())[0]!.payload;
    expect(p).toMatchObject({ topupTransferIds: [id], topupAmount: { minor: amount.minor.toString(), currency: amount.currency } });
    expect(BigInt((p['expected'] as { minor: string }).minor)).toBe(fee && !fee.covered ? 2_400n : 2_500n);
  });

  it('a load that came back is not measured against a fee: only an amount above the load is a break', async () => {
    const [r, over] = [await rail({ heldFor: 3 * DAY }), await rail({ heldFor: 3 * DAY })];
    await attempt(r, 1, { state: 'settled', amount: usd(2_400n) });
    await attempt(over, 1, { state: 'settled', amount: usd(2_501n) });
    for (const x of [r, over]) says(x, 'failed', { ids: [] });
    await night();
    expect([await reasons(r), await reasons(over)]).toEqual([['topup_without_payment'], ['topup_amount', 'topup_without_payment']]);
  });
});

describe('rail_journal', () => {
  it.each(['the load', 'the attempt', 'the settle key of the load', 'the settle key of the attempt'])('opens one case for a journal that names %s, and changes nothing', async (named) => {
    const r = await rail({ heldFor: 3 * DAY });
    const topUp = await toppedUp(r);
    const names: Record<string, { key: string; transferId?: string }> = {
      'the load': { key: `other-${uuidv7()}`, transferId: r.id }, 'the attempt': { key: `other-${uuidv7()}`, transferId: topUp },
      'the settle key of the load': { key: settleKey(r.key) }, 'the settle key of the attempt': { key: settleKey(topUpKey(r.id, 1)) },
    };
    await journal(names[named]!);
    const before = (await db.query('select id, state, updated_at from ops.transfer order by id')).rows;
    expect((await night()).breaks).toEqual({ rail_journal: 1 });
    await night(1);
    expect(await reasons(r)).toEqual(['rail_journal']);
    expect((await found())[0]!.payload['journalIds']).toHaveLength(1);
    expect((await db.query('select id, state, updated_at from ops.transfer order by id')).rows).toEqual(before);
  });
});

describe('what stays as it was', () => {
  it('a rail load the vendor still reads processing after ten days is vendor_stuck', async () => {
    const r = await rail();
    await db.query(`update ops.transfer set state = 'submitted', hold_releases_at = null, created_at = $2 where id = $1`, [r.id, ago(RECON_STUCK_AFTER_MS)]);
    says(r, 'processing');
    await night();
    expect(await reasons(r)).toEqual(['vendor_stuck']);
  });

  it('a purse load gets none of the rail classes', async () => {
    const r = await rail({ rail: false, heldFor: 5 * DAY });
    await journal({ key: settleKey(r.key), transferId: r.id });
    await db.query(`update ops.transfer set state = 'settled' where id = $1`, [r.id]);
    expect(await night()).toMatchObject({ clean: 1, breaks: {} });
    says(r, 'failed', { ids: [] });
    await night();
    expect(await reasons(r)).toEqual(['booked_not_paid']);
  });
});
