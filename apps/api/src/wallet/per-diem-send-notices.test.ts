// TST-NOT-001 (T-1901, REQ-NOT-001, REQ-PAY-012): the sender of a per-diem send that came back or never left is told once, by SMS through the real
// `NoticeGate`. PGlite, the MemberAccountSimulator for the legs; `Recorder` keeps no keys, so a second send of one notice always shows.
import { randomBytes, randomUUID } from 'node:crypto';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { BillingSimulator, MemberAccountSimulator, NotifyError, type Delivery, type MoveInput, type MoveResult, type Notification, type NotifyPort } from '@zuz/ports';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { NoticeGate, type GateOutcome } from '../notify/gate.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { P2P_ENTITLEMENT, P2pLimitService } from '../p2p/limits.ts';
import { PhoneOptOutService } from '../p2p/opt-out.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { runPerDiemMove, type PerDiemMoveDeps } from './per-diem-move.ts';
import { SEND_CANCELLED_TEMPLATE, SEND_FAILED_TEMPLATE, SEND_RETURNED_TEMPLATE, tellSenders, type SendNoticeDeps } from './per-diem-send-notices.ts';
import { endHeldSend, finishSend, SEND_NOTICE_MARKER, type SendOutcomeDeps } from './per-diem-send-outcome.ts';
import { insertSend, mintSendIds, moveSend, type PerDiemSend } from './per-diem-send-store.ts';

const NOW = new Date('2026-12-22T09:00:00Z'); // 11:00 in Israel
const NIGHT = new Date('2026-12-22T21:30:00Z'); // 23:30
const LATER = new Date('2026-12-22T11:00:00Z');
const PROVIDER = 'crowded';
const AMOUNT = money(2_500n, 'USD');
const HOUR = 3_600_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);

class SpySim extends MemberAccountSimulator {
  moves: string[] = [];
  before: ((key: string) => void) | undefined;
  override: ((key: string) => MoveResult | Error | undefined) | undefined;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    this.moves.push(key);
    this.before?.(key);
    const o = this.override?.(key);
    if (o instanceof Error) throw o;
    if (o) return o;
    return super.move(input, key);
  }
}
const sim = new SpySim();

let db: TestDatabase;
let limits: P2pLimitService;
let memberships: MembershipService;
let deps: SendOutcomeDeps;
beforeAll(async () => {
  db = await createTestDatabase();
  const plans = new PlanService(db);
  memberships = new MembershipService(db, plans, new BillingSimulator());
  limits = new P2pLimitService(db, memberships, new EntitlementService(db, plans), plans);
  await plans.ensurePlan('club', 'Zuz');
  await plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: { [P2P_ENTITLEMENT]: { limit: '250000', unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  deps = { db, limits };
}, 60_000);
afterAll(() => db.close());

interface World {
  send: PerDiemSend;
  move: PerDiemMoveDeps;
  senderAccount: string;
  recipientAccount: string;
}

let n = 0;
/** Two students of one institution and a send between them, its plan usage consumed as T-1731's admission does. */
async function world(o: { state?: 'held' | 'started'; funds?: bigint } = {}): Promise<World> {
  sim.moves = [];
  sim.before = undefined;
  sim.override = undefined;
  const k = ++n;
  const home = `h:chap${k}`;
  const inst = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  const mk = async (i: number) => {
    const id = uuidv7(NOW);
    const party = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, party]);
    const opened = await sim.openAccount({ subjectId: id, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415556${String(1000 + k * 10 + i)}` } }, `open-${id}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: opened.accountRef });
    return { id, party, account: opened.accountRef };
  };
  const s = await mk(1);
  const r = await mk(2);
  sim.credit(s.account, money(o.funds ?? 10_000n, 'USD'));
  const m = await memberships.create({ idempotencyKey: `m-${s.party}`, memberPartyId: s.party, funderPartyId: s.party, funderEmail: 'd@example.com', planCode: 'club' }, NOW);
  await memberships.setStatus(m.id, 'active', NOW);
  const plan = await limits.planFor(s.party);
  const ids = mintSendIds(NOW);
  const state = o.state ?? 'started';
  const send = await db.transaction(async (tx) => {
    await limits.admitPerDiem(tx, s.party, AMOUNT, plan, `${ids.workflowId}:usage`, NOW);
    return insertSend(tx, ids, { fromPartyId: s.party, idempotencyKey: `key-${randomUUID()}`, senderEnrolmentId: s.id, recipientEnrolmentId: r.id, toPartyId: r.party, amount: AMOUNT, market: 'IL', state, ...(state === 'held' ? { holdReleasesAt: LATER } : {}), now: NOW });
  });
  const move: PerDiemMoveDeps = { db, flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true }), transfers: new TransferService(db), port: sim, provider: PROVIDER, homeOf: async () => home };
  return { send, move, senderAccount: s.account, recipientAccount: r.account };
}

class Recorder implements NotifyPort {
  readonly sent: (Notification & { key: string })[] = [];
  async send(n: Notification, key: string): Promise<Delivery> {
    this.sent.push({ ...n, key });
    return { messageId: `m-${this.sent.length}`, channel: n.channel, status: 'sent' };
  }
  getDelivery(): Promise<Delivery> {
    throw new Error('not used');
  }
}

const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
let identity: PostgresIdentityRepository;
let port: Recorder;
let notices: SendNoticeDeps;
let phones = 0;
beforeAll(() => {
  identity = new PostgresIdentityRepository(db, pii);
});
beforeEach(async () => {
  // Every run reads the whole market: each case starts with no send and no queued text.
  await db.query('truncate ops.per_diem_send, notify.queued_notice');
  port = new Recorder();
  const noticeGate = new NoticeGate({ db, identity, port, optOuts: new PhoneOptOutService({ db, pii, audit: new AuditService(db) }), clock: () => new Date(0) });
  notices = { db, noticeGate, identity, market: 'IL' };
});

afterEach(() => vi.restoreAllMocks());

async function account(send: PerDiemSend, status: 'active' | 'closed' = 'active'): Promise<string> {
  const phone = `+97250${String(2_000_000 + ++phones)}`;
  await identity.createUser({ partyId: send.fromPartyId, phone, status, roles: [], createdAt: NOW.toISOString() });
  return phone;
}
const marker = (s: PerDiemSend) => getMarker(db, SEND_NOTICE_MARKER, s.id);
const run = (w: World) =>
  runPerDiemMove(w.move, { workflowId: w.send.workflowId, senderEnrolmentId: w.send.senderEnrolmentId, recipientEnrolmentId: w.send.recipientEnrolmentId, amount: w.send.amount }, NOW);

async function failedSend(endedAt = NOW, status: 'active' | 'closed' = 'active') {
  const w = await world({ state: 'held' });
  const phone = await account(w.send, status);
  expect(await endHeldSend(deps, w.send.id, 'failed', 'NOT_SENT', endedAt)).toBe(true);
  return { ...w, phone };
}
async function cancelledSend(code: 'RECOVERY_HOLD' | undefined) {
  const w = await world({ state: 'held' });
  const phone = await account(w.send);
  expect(await endHeldSend(deps, w.send.id, 'cancelled', code, NOW)).toBe(true);
  return { ...w, phone };
}
async function returnedSend() {
  const w = await world();
  const phone = await account(w.send);
  sim.before = (key) => {
    if (key.endsWith(':in')) sim.setStatus(w.recipientAccount, 'frozen');
  };
  expect((await run(w)).status).toBe('failed');
  expect(await finishSend(deps, w.send.id, NOW)).toMatchObject({ state: 'returned' });
  return { ...w, phone };
}

describe('tellSenders (TST-NOT-001)', () => {
  it('tells the sender, once, of each of the three ends, with the amount alone', async () => {
    const r = await returnedSend();
    const f = await failedSend();
    const c = await cancelledSend('RECOVERY_HOLD');
    await expect(tellSenders(notices, LATER)).resolves.toEqual({ told: 3, dropped: 0, suppressed: 0, errors: 0, next: undefined });
    await expect(tellSenders(notices, LATER)).resolves.toEqual({ told: 0, dropped: 0, suppressed: 0, errors: 0, next: undefined });
    const expected = [
      [r, SEND_RETURNED_TEMPLATE, 'returned'],
      [f, SEND_FAILED_TEMPLATE, 'failed'],
      [c, SEND_CANCELLED_TEMPLATE, 'cancelled'],
    ] as const;
    expect(port.sent).toHaveLength(3);
    for (const [w, template, state] of expected) {
      expect(port.sent.filter((m) => m.to === w.phone)).toEqual([{ channel: 'sms', to: w.phone, template, locale: 'en', category: 'money', data: { amount: '$25.00' }, key: `per-diem-send:${w.send.id}:${state}` }]);
      expect(await marker(w.send)).toBe('sent');
    }
  });

  it('tells nothing of a settled, held, pending or in-review send, a member\'s own cancel, another market, an old end or a closed account', async () => {
    const settled = await world();
    await account(settled.send);
    await run(settled);
    await finishSend(deps, settled.send.id, NOW);
    for (const state of ['held', 'started'] as const) await account((await world({ state })).send);
    // The row says `returned` and no leg shows it: that is a person's to read (T-1733).
    const inReview = await world();
    await account(inReview.send);
    await db.transaction((tx) => moveSend(tx, inReview.send.id, 'started', 'returned', { now: NOW }));
    await cancelledSend(undefined);
    await failedSend(at(-49 * HOUR));
    await failedSend(NOW, 'closed');
    await expect(tellSenders(notices, LATER)).resolves.toEqual({ told: 0, dropped: 0, suppressed: 0, errors: 0, next: undefined });
    await expect(tellSenders({ ...notices, market: 'US' }, LATER)).resolves.toMatchObject({ told: 0 });
    expect(port.sent).toEqual([]);
    expect(await marker(inReview.send)).toBeUndefined();
  });

  it('an end inside the 48 hours is still told', async () => {
    await failedSend(at(-47 * HOUR));
    await expect(tellSenders(notices, NOW)).resolves.toMatchObject({ told: 1 });
  });

  it.each<[GateOutcome, 'told' | 'dropped' | 'suppressed']>([
    [{ action: 'sent' }, 'told'],
    [{ action: 'queued', releaseAt: LATER.toISOString() }, 'told'],
    [{ action: 'dropped' }, 'dropped'],
    [{ action: 'suppressed', reason: 'opted_out' }, 'suppressed'],
    [{ action: 'suppressed', reason: 'channel_not_allowed' }, 'suppressed'],
  ])('marks the send on the gate answer %o, counts it as %s, and does not ask again', async (answer, count) => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const w = await failedSend();
    let asked = 0;
    const d: SendNoticeDeps = { ...notices, noticeGate: { send: async () => ((asked += 1), answer) } };
    await expect(tellSenders(d, LATER)).resolves.toEqual({ told: 0, dropped: 0, suppressed: 0, [count]: 1, errors: 0, next: undefined });
    await tellSenders(d, LATER);
    expect(asked).toBe(1);
    expect(await marker(w.send)).toBe(answer.action);
    expect(warned).toHaveBeenCalledTimes(count === 'dropped' ? 1 : 0);
  });

  it('a text refused for good, as with an unbound template, writes one line with the event and the send id alone', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const w = await failedSend();
    port.send = () => Promise.reject(new NotifyError('VALIDATION_FAILED', 'no such template'));
    await expect(tellSenders(notices, LATER)).resolves.toMatchObject({ told: 0, dropped: 1, errors: 0 });
    await tellSenders(notices, LATER);
    expect(warned.mock.calls).toEqual([[JSON.stringify({ level: 'warn', event: 'per_diem_send.notice_dropped', sendId: w.send.id })]]);
  });

  it('in quiet hours one text is stored and repeat runs add none', async () => {
    const w = await failedSend(NIGHT);
    await expect(tellSenders(notices, NIGHT)).resolves.toMatchObject({ told: 1 });
    await tellSenders(notices, NIGHT);
    expect(port.sent).toEqual([]);
    expect((await db.query('select 1 from notify.queued_notice')).rows).toHaveLength(1);
    expect(await marker(w.send)).toBe('queued');
  });

  it('a crash before the marker is a replay the key absorbs', async () => {
    const w = await failedSend();
    let crashed = false;
    const crashing: Database = { transaction: db.transaction.bind(db), query: (sql, params) => (!crashed && sql.startsWith('insert into ops.workflow_marker') ? ((crashed = true), Promise.reject(new Error('gone'))) : db.query(sql, params)) };
    await expect(tellSenders({ ...notices, db: crashing }, LATER)).resolves.toMatchObject({ told: 0, errors: 1 });
    await expect(tellSenders(notices, LATER)).resolves.toMatchObject({ told: 1, errors: 0 });
    expect(port.sent).toHaveLength(1);
    expect(await marker(w.send)).toBe('sent');
  });

  it('a call that throws writes no marker, does not stop the next, and is asked again', async () => {
    const first = await failedSend(at(-HOUR));
    const second = await failedSend();
    const boom = new Error('down');
    let thrown = false;
    const d: SendNoticeDeps = { ...notices, noticeGate: { send: (...args) => (!thrown ? ((thrown = true), Promise.reject(boom)) : notices.noticeGate.send(...args)) } };
    await expect(tellSenders(d, LATER)).resolves.toEqual({ told: 1, dropped: 0, suppressed: 0, errors: 1, next: undefined, fault: boom });
    expect(await marker(first.send)).toBeUndefined();
    expect(await marker(second.send)).toBe('sent');
    await expect(tellSenders(d, LATER)).resolves.toMatchObject({ told: 1 });
    expect(await marker(first.send)).toBe('sent');
  });

  it('a send that is never marked does not hold the page: the next run starts after it', async () => {
    await failedSend(at(-2 * HOUR), 'closed');
    const second = await failedSend(at(-HOUR));
    const one = await tellSenders(notices, LATER, { limit: 1 });
    expect(one).toMatchObject({ told: 0 });
    await expect(tellSenders(notices, LATER, { limit: 1, after: one.next })).resolves.toMatchObject({ told: 1 });
    expect(await marker(second.send)).toBe('sent');
  });

  it('a read that fails is answered, not thrown, and keeps the cursor', async () => {
    const boom = new Error('down');
    const after = { createdAt: NOW, id: uuidv7(NOW) };
    await expect(tellSenders({ ...notices, db: { transaction: db.transaction.bind(db), query: () => Promise.reject(boom) } }, LATER, { after })).resolves.toEqual({ told: 0, dropped: 0, suppressed: 0, errors: 1, next: after, fault: boom });
  });
});
