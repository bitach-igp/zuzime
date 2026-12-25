// T-2005 (REQ-PO-001, REQ-PO-002, REQ-LED-001): a payout whose run stopped is finished by the worker's sweep alone, or ended when nothing was set aside for
// it; it is asked for again only while the rail is sure to know its key; the payer of a failed payout is told once; and one that keeps failing with an
// error goes to a person once. A process here stops right after one of its writes, or right after the rail took the payout. The rail is a stub.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, toWire, uuidv7 } from '@zuz/domain';
import { PayoutError, type NotifySimulator, type PayoutPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { ApprovalService } from '../approvals/service.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import { TransferService, type Transfer } from '../transfers/service.ts';
import { CHECKING_TEMPLATE, COOL_OFF_MS, FAILED_TEMPLATE, PayoutService, runPayout, type PayoutInput, type PayoutRun } from './service.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const IBAN = 'IL620108000000099999999';
const FUNDS = 1_000_000n;
const SMALL = 100_000n;
/** To a new payee this cools off. */
const COOLS = 300_000n;

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let now = new Date('2026-12-01T09:00:00Z');
let on = true;
let seq = 0;
const flags: FeatureFlags = { isOn: (key) => key !== 'payouts.nium' || on, keys: () => ['payouts.nium'] };
const advance = (ms: number) => void (now = new Date(now.getTime() + ms));

type Mode = 'up' | 'down' | 'refuses' | 'loses';
/** Remembers a key for 24 hours after its first call, which is all the port promises. */
class Rail implements PayoutPort {
  mode: Mode = 'up';
  asked: string[] = [];
  made: { key: string; payoutId: string; at: number }[] = [];
  validatePayee = async () => ({ valid: true, reasons: [] });
  async createPayout(i: Parameters<PayoutPort['createPayout']>[0], key: string) {
    this.asked.push(key);
    if (this.mode === 'down') throw new PayoutError('PROVIDER_UNAVAILABLE', 'the rail says 503 for IL62');
    if (this.mode === 'refuses') throw new PayoutError('INVALID_PAYEE', 'NAME_MISMATCH');
    let known = this.made.find((m) => m.key === key && now.getTime() - m.at < DAY);
    if (!known) this.made.push((known = { key, payoutId: `rail-${uuidv7()}`, at: now.getTime() }));
    if (this.mode === 'loses') throw new PayoutError('PROVIDER_UNAVAILABLE', 'timeout');
    return { payoutId: known.payoutId, payee: i.payee, amount: i.amount, status: 'processing' as const };
  }
  getPayout = async () => { throw new Error('not asked'); };
  parseWebhook = async () => { throw new Error('not asked'); };
}
const rail = new Rail();

/** One process: with `stopAfter`, it stops right after its n-th write, where the rail taking a payout is a write too. */
function service(stopAfter = 0): { payouts: PayoutService; approvals: ApprovalService; transfers: TransferService; accounts: AccountService; stopped: () => boolean } {
  let writes = 0;
  let stopped = false;
  const step = async <T,>(writing: boolean, go: () => Promise<T>): Promise<T> => {
    if (stopped) throw new Error('process stopped');
    const out = await go();
    if (writing && (writes += 1) === stopAfter) {
      stopped = true;
      throw new Error('process stopped');
    }
    return out;
  };
  const base: Database = { query: (t, p) => step(/^\s*(insert|update)/i.test(t), () => db.query(t, p)), transaction: (fn) => step(true, () => db.transaction(fn)) };
  const port: PayoutPort = { validatePayee: rail.validatePayee, getPayout: rail.getPayout, parseWebhook: rail.parseWebhook, createPayout: (i, k) => step(true, () => rail.createPayout(i, k)) };
  const s = app.services;
  const ledger = new PostgresLedger(base);
  const [approvals, accounts, transfers] = [new ApprovalService(base), new AccountService(base, ledger), new TransferService(base, 'IL')];
  const noticeGate = { send: ((...a) => (stopped ? Promise.reject(new Error('process stopped')) : s.noticeGate.send(...a))) as typeof s.noticeGate.send };
  return { approvals, accounts, transfers, stopped: () => stopped, payouts: new PayoutService({ db: base, port, ledger, accounts, transfers, approvals, noticeGate, flags, provider: 'simulator', kyb: s.kybGate, payoutAccounts: s.payoutAccounts, identity: s.identity, staffOf: s.staffOf }) };
}

const rows = async <T,>(sql: string, args: unknown[]) => (await db.query<T>(sql, args)).rows;

/** A member with money and one device, and the one payout they ask for. */
async function start(minor = SMALL, o: { institution?: boolean; known?: boolean } = {}) {
  const party = uuidv7();
  const key = `t2005-${++seq}-payout`;
  const accounts = app.services.accounts;
  const finance = uuidv7();
  if (o.institution) {
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [party]);
    await decideKyb(db, party);
    await verifiedPayoutAccount(db, party, IBAN, 'Yeshivat Example');
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [finance, party]);
  } else {
    await app.services.identity.createUser({ partyId: party, phone: `+97250200${String(1000 + seq)}`, status: 'active', roles: ['member'], createdAt: now.toISOString() });
    await app.services.identity.upsertDevice({ partyId: party, deviceId: `d-${seq}`, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: `ExponentPushToken[t2005-${seq}]` });
  }
  const own = o.institution ? await accounts.institutionAccount(party, 'ILS') : await accounts.memberAccount(party, 'wallet', 'ILS');
  const partner = await accounts.systemAccount('partner_settlement', 'ILS');
  await app.services.ledger.post({ idempotencyKey: `t2005-fund-${party}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: FUNDS }, { accountId: own, currency: 'ILS', amountMinor: -FUNDS }] });
  const payeeId = uuidv7();
  await db.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at, first_settled_at) values ($1, $2, $3, '9999', 'Yeshivat Example', null, $4, $4, $5)`, [payeeId, party, IBAN, now, o.known ? now : null]);
  const body = { payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: toWire(money(minor, 'ILS')), reference: 'tuition' };
  const input: PayoutInput = { partyId: party, source: o.institution ? { kind: 'institution', requestedBy: finance, requesterRole: 'finance' } : { kind: 'member' }, payeeId, payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: money(minor, 'ILS'), reference: 'tuition' };
  const row = () => app.services.transfers.byKey(key);
  const live = async () => (await row())!;
  const listed = async (at = now) => (await service().payouts.resumable(at, 100_000)).some((t) => t.idempotencyKey === key);
  return {
    party, key, input, payeeId, row, live, listed,
    ask: (s = service()) => s.payouts.request(party, body, key, now),
    /** The worker's sweep, for this payout alone. */
    sweep: async (s = service()): Promise<PayoutRun | { error: unknown } | undefined> => {
      const [t] = (await s.payouts.resumable(now, 100_000)).filter((x) => x.idempotencyKey === key);
      const turn = t && (await s.payouts.resume(t, now).catch((error: unknown) => ({ error })));
      if (s.stopped()) return turn;
      for (const x of (await s.payouts.toBeTold(100_000)).filter((y) => y.idempotencyKey === key)) await s.payouts.tellHeld(x, now);
      for (const x of (await s.payouts.failedToBeTold(now, 100_000)).filter((y) => y.idempotencyKey === key)) await s.payouts.tellFailed(x, now);
      return turn;
    },
    message: async (status: 'settled' | 'failed', payoutId = rail.made.find((m) => m.key === key)!.payoutId) => service().payouts.applyWebhook({ provider: 'payout', eventId: `evt-${uuidv7()}`, receivedAt: now.toISOString(), signatureOk: true, payload: { idempotencyKey: key, payout: { payoutId, status, amount: toWire(input.amount), ...(status === 'failed' ? { failureReason: 'ACCOUNT_CLOSED' } : {}) } } }, now),
    journals: async () => (await rows<{ k: string }>(`select substr(idempotency_key, length($1) + 2) as k from ledger.journal where transfer_id = (select id from ops.transfer where idempotency_key = $1) order by k`, [key])).map((r) => r.k),
    balances: async () => Object.fromEntries((await rows<{ type: string; b: string }>(`select a.type::text as type, b.balance_minor::text as b from ledger.account a join ops.account_balance b on b.account_id = a.id where a.owner_party_id = $1 and b.balance_minor <> 0`, [party])).map((r) => [r.type, -BigInt(r.b)])),
    refs: async () => rows('select 1 from ops.external_ref where entity_type = $1 and entity_id = $2', ['transfer', (await live()).id]).then((r) => r.length),
    cases: async () => (await rows<{ payload: Record<string, unknown> }>(`select payload from ops.case where kind = 'payout_outcome_unknown' and payload->>'transferId' = $1`, [(await live()).id])).map((r) => r.payload),
    told: async (template = FAILED_TEMPLATE) => {
      const { id } = await live();
      return (host.simulators.notify as NotifySimulator).sent.filter((m) => m.template === template && m.data['transferId'] === id).map((m) => m.data['reason']);
    },
    asked: () => rail.asked.filter((k) => k === key).length,
    made: () => rail.made.filter((m) => m.key === key).length,
  };
}
type Payout = Awaited<ReturnType<typeof start>>;

/** Runs the payout's request in a process that stops after its n-th write; false when it came to its end before that. */
async function stopRequest(p: Payout, after: number): Promise<boolean> {
  const s = service(after);
  await p.ask(s).catch(() => undefined);
  return s.stopped();
}
/** Stops the request at the first write after which `when` holds. */
async function stopWhen(minor: number | bigint, when: (p: Payout, t: Transfer | undefined) => Promise<boolean> | boolean): Promise<Payout> {
  for (let n = 1; ; n += 1) {
    const p = await start(BigInt(minor));
    if (!(await stopRequest(p, n))) throw new Error('no such stop');
    if (await when(p, await p.row())) return p;
  }
}
const inState = (state: string) => (_: Payout, t: Transfer | undefined) => t?.state === state;
const withPayee = async (_: Payout, t: Transfer | undefined) => t !== undefined && (await getMarker(db, 'payout_payee', t.id)) !== undefined;
/** The payout journal was posted, nothing else. */
const posted = async (p: Payout) => (await p.row()) !== undefined && (await p.journals()).includes('settle');

/** At the rail once: one payout there, one payout journal, the reference and the journal on the row, an empty reserve, nothing for a person and nothing to tell. */
async function expectSent(p: Payout, note = ''): Promise<void> {
  const t = await p.live();
  expect(['submitted', 'pending'], note).toContain(t.state);
  expect(t.journalId, note).toBeDefined();
  expect([p.made(), await p.refs(), (await p.journals()).filter((k) => k.startsWith('settle'))], note).toEqual([1, 1, ['settle']]);
  expect(await p.balances(), note).toEqual({ wallet: FUNDS - p.input.amount.minor });
  expect([await p.cases(), await p.told()], note).toEqual([[], []]);
  expect(await p.listed(new Date(now.getTime() + HOUR)), note).toBe(false);
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  app = approvalsAsGiven(createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags }));
}, 60_000);
afterAll(async () => db.close());
beforeEach(() => {
  rail.mode = 'up';
  on = true;
});

describe('the worker finishes a payout that stopped (T-2005, TST-PO-002)', () => {
  it('a small payout, stopped after any write: the sweep alone brings it to the rail once', async () => {
    const seen = new Set<string>();
    for (let n = 1; ; n += 1) {
      const p = await start();
      const stopped = await stopRequest(p, n);
      const t = await p.row();
      if (!stopped) break;
      if (!t || !(await withPayee(p, t))) continue;
      seen.add(`${t.state}${(await p.journals()).join()}${await p.refs()}`);
      const asked = p.asked();
      advance(6 * MIN);
      for (let i = 0; i < 2; i += 1) await p.sweep();
      await expectSent(p, `stopped after write ${n}`);
      // Once the reference is recorded the rail is not asked again.
      expect(p.asked() - asked, `stopped after write ${n}`).toBeLessThanOrEqual(1);
    }
    expect([...seen]).toEqual(['created0', 'createdsettle0', 'createdsettle1', 'submittedsettle1']);
  }, 60_000);

  it('a payout that cools off, stopped after any write of its request or of the run after the cool-off: the same', async () => {
    for (const second of [false, true]) {
      for (let n = 1; ; n += 1) {
        const p = await start(COOLS);
        let stopped: boolean;
        if (second) {
          await p.ask();
          advance(COOL_OFF_MS);
          const s = service(n);
          await runPayout(s.payouts, p.input, p.key, now).catch(() => undefined);
          stopped = s.stopped();
        } else stopped = await stopRequest(p, n);
        if (!stopped) break;
        const t = await p.row();
        if (!t || !(await withPayee(p, t))) continue;
        const note = `${second ? 'the run after the cool-off' : 'the request'} stopped after write ${n}`;
        advance(6 * MIN);
        await p.sweep();
        if (!second) {
          expect([(await p.live()).state, await p.journals()], note).toEqual(['pending_hold', ['reserve']]);
          advance(COOL_OFF_MS);
          await p.sweep();
        }
        await p.sweep();
        await expectSent(p, note);
        expect((await app.services.transfers.history((await p.live()).id)).map((e) => e.to), note).toEqual(['created', 'submitted', 'pending_hold', 'pending']);
      }
    }
  }, 60_000);

  it('a payee that became known between the two steps of the cool-off: the payout is sent; with the rail down it is asked again, then held at 30 minutes', async () => {
    for (const mode of ['up', 'down'] as const) {
      const p = await stopWhen(COOLS, inState('submitted'));
      await db.query('update ops.payee set first_settled_at = $2 where id = $1', [p.payeeId, now]);
      rail.mode = mode;
      advance(5 * MIN);
      const first = await p.sweep();
      if (mode === 'up') {
        await expectSent(p);
        continue;
      }
      expect(first).toMatchObject({ error: { code: 'PROVIDER_UNAVAILABLE' } });
      advance(6 * MIN);
      await p.sweep();
      expect([p.asked(), await p.cases()]).toEqual([2, []]);
      advance(24 * MIN);
      expect(await p.sweep()).toMatchObject({ waiting: 'review' });
      expect((await p.cases()).map((c) => c['reason'])).toEqual(['no_answer']);
      expect(await p.listed()).toBe(false);
    }
  });

  it('a request still running is left alone: nothing at 4 minutes, a try at 5, also when its approval stands', async () => {
    for (const when of [withPayee, async (p: Payout, t: Transfer | undefined) => t !== undefined && (await app.services.approvals.find('payout', t.id))?.status === 'approved' && (await p.journals()).length === 0]) {
      const p = await stopWhen(SMALL, when);
      advance(4 * MIN);
      expect(await p.sweep()).toBeUndefined();
      expect(p.asked()).toBe(0);
      advance(MIN);
      await p.sweep();
      await expectSent(p);
    }
  });

  it('one with no payee recorded ends unpaid: no journal, the rail not asked, one push, and the member\'s repeat answers it', async () => {
    const p = await stopWhen(SMALL, inState('created'));
    expect(await withPayee(p, await p.row())).toBe(false);
    advance(5 * MIN);
    for (let i = 0; i < 3; i += 1) {
      await p.sweep();
      advance(6 * MIN);
    }
    expect(await p.live()).toMatchObject({ state: 'failed', failureCode: 'PAYOUT_FAILED' });
    expect([await p.journals(), p.asked(), await p.told(), await p.cases()]).toEqual([[], 0, ['PAYOUT_FAILED'], []]);
    expect(await p.balances()).toEqual({ wallet: FUNDS });
    expect(await p.ask()).toMatchObject({ id: (await p.live()).id, state: 'failed' });
  });

  it('with nothing set aside it goes on at 23 hours and ends at 25, its open approval request closed; the member\'s repeat then answers the ended payout', async () => {
    const open = async (_: Payout, t: Transfer | undefined) => t !== undefined && (await app.services.approvals.find('payout', t.id))?.status === 'pending';
    for (const [hours, when] of [[23, open], [25, open], [25, withPayee]] as const) {
      const p = await stopWhen(SMALL, when);
      advance(hours * HOUR);
      await p.sweep();
      if (hours === 23) {
        await expectSent(p);
        continue;
      }
      const { id } = await p.live();
      expect(await p.live()).toMatchObject({ state: 'failed', failureCode: 'PAYOUT_FAILED' });
      expect([await p.journals(), p.asked(), await p.told()]).toEqual([[], 0, ['PAYOUT_FAILED']]);
      expect((await app.services.approvals.find('payout', id))?.status).toBe(when === open ? 'expired' : undefined);
      expect(await p.ask()).toMatchObject({ id, state: 'failed' });
      expect(p.asked()).toBe(0);
    }
  });

  it('a stop between the end of an old payout and the closing of its approval request leaves both to the sweep', async () => {
    const p = await stopWhen(SMALL, async (_, t) => t !== undefined && (await app.services.approvals.find('payout', t.id))?.status === 'pending');
    advance(25 * HOUR);
    // The mark of the try, then the end.
    expect(await p.sweep(service(2))).toMatchObject({ error: { message: 'process stopped' } });
    expect((await p.live()).state).toBe('failed');
    advance(5 * MIN);
    await p.sweep();
    expect((await app.services.approvals.find('payout', (await p.live()).id))?.status).toBe('expired');
    expect(await p.told()).toEqual(['PAYOUT_FAILED']);
  });

  it('an institution\'s payout with no approval request is taken once it has not changed for 5 minutes; one that waits for a second person is not', async () => {
    const [unnamed, waiting] = [await start(SMALL, { institution: true }), await start(600_000n, { institution: true, known: true })];
    const t = await app.services.transfers.create({ idempotencyKey: unnamed.key, kind: 'payout', fromPartyId: unnamed.party, amount: unnamed.input.amount, note: 'tuition' }, now);
    expect((await runPayout(service().payouts, waiting.input, waiting.key, now)).waiting).toBe('approval');
    advance(4 * MIN);
    expect(await unnamed.listed()).toBe(false);
    advance(2 * DAY);
    expect([await unnamed.listed(), await waiting.listed()]).toEqual([true, false]);
    // The same between the two steps of a cool-off.
    await app.services.transfers.apply(t.id, 'submit', now);
    advance(2 * DAY);
    expect(await unnamed.listed()).toBe(true);
  });

  /**
   * An institution's payout with its approval request and without the requester's own approval. The two are written in one transaction
   * (T-2166), so the request is planted here beside a payout stopped right after its transfer.
   */
  const unapproved = async (minor = SMALL) => {
    const p = await start(minor, { institution: true, known: true });
    await runPayout(service(1).payouts, p.input, p.key, now).catch(() => undefined);
    const { id } = await p.live();
    const required = minor > 500_000n ? 2 : 1;
    await db.query(
      `insert into ops.approval_request (id, kind, subject, payload, amount_minor, currency, required, scope, requested_by, status, expires_at, created_at) values ($1, 'payout', $2, '{}', $3, 'ILS', $4, $5, $6, $7, $8, $9)`,
      [uuidv7(), id, minor.toString(), required, p.party, (p.input.source as { requestedBy: string }).requestedBy, required === 1 ? 'pending' : 'awaiting_second_approval', new Date(now.getTime() + 7 * DAY), now],
    );
    return p;
  };
  const decisions = async (p: Payout) => (await rows<{ decided_by: string }>('select d.decided_by from ops.approval_decision d join ops.approval_request r on r.id = d.request_id where r.subject = $1', [(await p.live()).id])).map((r) => r.decided_by);

  it('an institution\'s payout stopped between its approval request and the requester\'s approval goes on at 5 minutes with that approval alone, two sweeps at once included', async () => {
    for (const sweeps of [1, 2]) {
      const p = await unapproved();
      advance(4 * MIN);
      expect(await p.sweep()).toBeUndefined();
      advance(MIN);
      const turns = await Promise.all(Array.from({ length: sweeps }, () => p.sweep()));
      for (const turn of turns) expect(turn).toMatchObject({ transfer: { idempotencyKey: p.key } });
      expect(await decisions(p)).toEqual([(p.input.source as { requestedBy: string }).requestedBy]);
      expect([p.made(), await p.refs(), await p.journals(), await p.balances(), await p.cases()]).toEqual([1, 1, ['settle'], { institution_master: FUNDS - SMALL }, []]);
    }
  });

  it('one that stopped there goes on at 23 hours and ends at 25: nothing posted, nobody asked, its request closed; a repeat then answers the ended payout', async () => {
    for (const hours of [23, 25]) {
      const p = await unapproved();
      advance(hours * HOUR);
      await p.sweep();
      if (hours === 23) {
        expect([(await decisions(p)).length, p.made(), await p.journals()]).toEqual([1, 1, ['settle']]);
        continue;
      }
      const { id } = await p.live();
      expect(await p.live()).toMatchObject({ state: 'failed', failureCode: 'PAYOUT_FAILED' });
      expect((await app.services.approvals.find('payout', id))?.status).toBe('expired');
      advance(6 * MIN);
      expect(await p.sweep()).toBeUndefined();
      expect(await runPayout(service().payouts, p.input, p.key, now)).toMatchObject({ transfer: { id, state: 'failed' } });
      expect([await decisions(p), await p.journals(), p.asked(), await p.cases(), await p.balances()]).toEqual([[], [], 0, [], { institution_master: FUNDS }]);
    }
  });

  it('a repeat that comes between the end of such a payout and the closing of its request writes no approval', async () => {
    const p = await unapproved();
    advance(25 * HOUR);
    // The mark of the try, then the end.
    await p.sweep(service(2));
    const { id } = await p.live();
    expect([(await p.live()).state, (await app.services.approvals.find('payout', id))?.status]).toEqual(['failed', 'pending']);
    expect(await runPayout(service().payouts, p.input, p.key, now)).toMatchObject({ transfer: { id, state: 'failed' } });
    expect(await decisions(p)).toEqual([]);
    advance(5 * MIN);
    await p.sweep();
    expect((await app.services.approvals.find('payout', id))?.status).toBe('expired');
  });

  it.each([SMALL, 600_000n])('one of %s that stopped there and lapsed ends once, with no case', async (minor) => {
    const p = await unapproved(minor);
    advance(8 * DAY);
    expect(await p.sweep()).toMatchObject({ transfer: { state: 'failed', failureCode: 'APPROVAL_EXPIRED' } });
    advance(DAY);
    expect(await p.sweep()).toBeUndefined();
    const { id } = await p.live();
    expect(await rows(`select 1 as n from ops.transfer_event where transfer_id = $1 and to_state = 'failed'`, [id])).toHaveLength(1);
    expect((await app.services.approvals.find('payout', id))?.status).toBe('expired');
    expect([await decisions(p), await p.journals(), p.asked(), await p.cases(), await p.balances()]).toEqual([[], [], 0, [], { institution_master: FUNDS }]);
  });

  it('an institution\'s payout stopped between the two steps of its cool-off goes on under the name of its requester, then waits for the second person', async () => {
    const p = await start(600_000n, { institution: true });
    const s = service().payouts;
    await app.services.transfers.apply((await s.begin(p.input, p.key, now)).id, 'submit', now);
    advance(5 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'cooling_off' });
    advance(COOL_OFF_MS);
    expect(await p.sweep()).toMatchObject({ waiting: 'approval' });
    expect((await app.services.approvals.find('payout', (await p.live()).id))).toMatchObject({ requestedBy: (p.input.source as { requestedBy: string }).requestedBy, status: 'awaiting_second_approval' });
    advance(HOUR);
    expect(await p.listed()).toBe(false);
  });

  it('one whose payee became known there waits for its second person with its money set aside, untaken until they approve', async () => {
    const p = await start(600_000n, { institution: true });
    await app.services.transfers.apply((await service().payouts.begin(p.input, p.key, now)).id, 'submit', now);
    await db.query('update ops.payee set first_settled_at = $2 where id = $1', [p.payeeId, now]);
    advance(5 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'approval', transfer: { state: 'submitted' } });
    expect(await p.journals()).toEqual(['reserve']);
    advance(HOUR);
    expect(await p.listed()).toBe(false);
    const { approvals } = app.services;
    await approvals.decide((await approvals.find('payout', (await p.live()).id))!.id, { partyId: uuidv7(), role: 'finance' }, 'approve', now, { expectedKind: 'payout', reason: 'checked' });
    await p.sweep();
    expect([p.made(), await p.journals()]).toEqual([1, ['reserve', 'settle']]);
  });

  it('with payouts off, one not sent yet waits where it stands and one past its cool-off can be cancelled; on again, the waiting one goes', async () => {
    const [created, cooled, cancelled, unreserved] = [await stopWhen(SMALL, withPayee), await start(COOLS), await start(COOLS), await stopWhen(COOLS, inState('pending_hold'))];
    await cooled.ask();
    await cancelled.ask();
    advance(6 * MIN);
    on = false;
    // The reserve that is due is posted.
    await unreserved.sweep();
    expect(await unreserved.journals()).toEqual(['reserve']);
    expect(await created.sweep()).toMatchObject({ waiting: 'switched_off', transfer: { state: 'created' } });
    advance(COOL_OFF_MS - HOUR);
    expect(await created.sweep()).toMatchObject({ waiting: 'switched_off' });
    advance(HOUR);
    for (const p of [cooled, cancelled]) expect(await p.sweep()).toMatchObject({ waiting: 'switched_off', transfer: { state: 'pending_hold' } });
    expect([created, cooled, cancelled].map((p) => p.asked())).toEqual([0, 0, 0]);
    expect(await service().payouts.cancel((await cancelled.live()).id, cancelled.party, now)).toMatchObject({ state: 'cancelled' });
    expect(await cancelled.balances()).toEqual({ wallet: FUNDS });
    advance(3 * DAY);
    expect(await cooled.sweep()).toMatchObject({ waiting: 'switched_off' });
    expect(await cooled.cases()).toEqual([]);
    on = true;
    await cooled.sweep();
    await expectSent(cooled);
    expect(cancelled.asked()).toBe(0);
  });

  it('with payouts off, one the rail was asked for is asked again and recorded, or held', async () => {
    const attempted = async (p: Payout) => (await posted(p)) && (await getMarker(db, 'payout_attempt', (await p.live()).id)) !== undefined;
    for (const mode of ['up', 'down'] as const) {
      const p = await stopWhen(SMALL, attempted);
      on = false;
      rail.mode = mode;
      advance(31 * MIN);
      await p.sweep();
      if (mode === 'up') await expectSent(p);
      else expect((await p.cases()).map((c) => c['reason'])).toEqual(['no_answer']);
      on = true;
      rail.mode = 'up';
    }
  });

  it('with payouts off, an ending that began is finished, a lapsed approval ends its payout and the notices go', async () => {
    const p = await start(COOLS);
    await p.ask();
    await expect(service(1).payouts.cancel((await p.live()).id, p.party, now)).rejects.toThrow('process stopped');
    const lapsed = await start(600_000n, { institution: true, known: true });
    await runPayout(service().payouts, lapsed.input, lapsed.key, now);
    const old = await stopWhen(SMALL, inState('created'));
    on = false;
    await p.sweep();
    expect([(await p.live()).state, await p.balances()]).toEqual(['cancelled', { wallet: FUNDS }]);
    advance(8 * DAY);
    await lapsed.sweep();
    expect(await lapsed.live()).toMatchObject({ state: 'failed', failureCode: 'APPROVAL_EXPIRED' });
    expect(await lapsed.balances()).toEqual({ institution_master: FUNDS });
    await old.sweep();
    expect(await old.told()).toEqual(['PAYOUT_FAILED']);
  });
});

describe('asking again after days (T-2005, TST-PO-002)', () => {
  const lost = async (minor = SMALL) => {
    const p = await start(minor);
    rail.mode = 'loses';
    await expect(p.ask()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    rail.mode = 'up';
    expect([p.made(), await p.refs()]).toEqual([1, 0]);
    return p;
  };

  it('at 11 hours the lost answer is had again', async () => {
    for (const again of ['sweep', 'ask'] as const) {
      const p = await lost();
      advance(11 * HOUR);
      await p[again]();
      await expectSent(p);
      expect(p.asked()).toBe(2);
    }
  });

  it.each([['the sweep', 'sweep', 13], ['the sweep', 'sweep', 72], ['the member\'s repeat', 'ask', 13], ['the member\'s repeat', 'ask', 72]] as const)('by %s (%s) at %i hours the rail is not asked: held for a person, with one notice that it is being checked', async (_who, again, hours) => {
    const p = await lost();
    advance(hours * HOUR);
    await p[again]();
    for (let i = 0; i < 2; i += 1) await p.sweep();
    expect(await p.ask()).toMatchObject({ state: 'processing', beingChecked: true });
    expect([p.asked(), p.made()]).toEqual([1, 1]);
    expect((await p.cases()).map((c) => c['reason'])).toEqual(['too_old_to_ask']);
    expect([(await p.told(CHECKING_TEMPLATE)).length, await p.told()]).toEqual([1, []]);
    expect(await p.journals()).toEqual(['settle']);
    // The rail's own message still ends it.
    await p.message('settled');
    expect((await p.live()).state).toBe('settled');
  });

  it('one with a reference and the row not marked is recorded as sent at any age and not asked for', async () => {
    for (const hours of [1, 72]) {
      const p = await stopWhen(SMALL, async (x, t) => t !== undefined && (await x.refs()) === 1);
      expect((await p.live()).state).toBe('created');
      advance(hours * HOUR);
      await p.sweep();
      await expectSent(p);
      expect(p.asked()).toBe(1);
    }
  });

  it('one with a reference at another provider is recorded as sent and not asked for, by the sweep or the member', async () => {
    const p = await stopWhen(SMALL, posted);
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('transfer', $1, 'previous-rail', $2)`, [(await p.live()).id, `old-${p.key}`]);
    advance(HOUR);
    await p.sweep();
    expect(await p.live()).toMatchObject({ state: 'submitted', journalId: expect.any(String) });
    await p.ask();
    expect([p.asked(), await p.cases()]).toEqual([0, []]);
  });

  it('one never attempted is asked for, once, at any age', async () => {
    const p = await stopWhen(SMALL, posted);
    expect(p.asked()).toBe(0);
    advance(72 * HOUR);
    for (let i = 0; i < 2; i += 1) await p.sweep();
    await expectSent(p);
    expect(p.asked()).toBe(1);
  });
});

describe('a first call long after the journal (T-2005, TST-PO-002)', () => {
  it('another sweep that meets it leaves the payout to it', async () => {
    const p = await stopWhen(SMALL, posted);
    advance(72 * HOUR);
    const create = rail.createPayout.bind(rail);
    let met: unknown;
    const spy = vi.spyOn(rail, 'createPayout').mockImplementationOnce(async (...a) => ((met = await p.sweep()), create(...a)));
    await p.sweep();
    spy.mockRestore();
    expect(met).toMatchObject({ transfer: { idempotencyKey: p.key } });
    await expectSent(p);
    expect(p.asked()).toBe(1);
  });

  it('the member\'s repeat that meets it answers the payout as it stands', async () => {
    const p = await stopWhen(SMALL, posted);
    advance(72 * HOUR);
    const create = rail.createPayout.bind(rail);
    const before = await service().payouts.view(await p.live());
    let met: unknown;
    const spy = vi.spyOn(rail, 'createPayout').mockImplementationOnce(async (...a) => ((met = await p.ask()), create(...a)));
    await p.sweep();
    spy.mockRestore();
    expect(met).toEqual({ ...before, newPayee: false });
    await expectSent(p);
    expect(p.asked()).toBe(1);
  });

  it('an attempt recorded with no time is held for a person and not asked for again', async () => {
    const p = await stopWhen(SMALL, posted);
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value) values ('payout_attempt', $1, 0, 'simulator')`, [(await p.live()).id]);
    advance(13 * HOUR);
    expect(await p.sweep()).toMatchObject({ waiting: 'review' });
    expect([p.asked(), (await p.cases()).map((c) => c['reason'])]).toEqual([0, ['too_old_to_ask']]);
  });

  it('one whose process stopped during it is held 5 minutes after it, and not asked for again', async () => {
    for (let n = 1; ; n += 1) {
      const p = await stopWhen(SMALL, posted);
      advance(72 * HOUR);
      const s = service(n);
      await p.sweep(s);
      if (!s.stopped()) throw new Error('no such stop');
      if (p.asked() === 0) continue;
      expect(await p.refs()).toBe(0);
      for (const [wait, reasons] of [[MIN, []], [3 * MIN, []], [MIN, ['too_old_to_ask']]] as const) {
        advance(wait);
        await p.sweep();
        expect([p.asked(), (await p.cases()).map((c) => c['reason'])]).toEqual([1, reasons]);
      }
      return;
    }
  });
});

describe('the payer of a failed payout is told once (T-2005, TST-PO-002)', () => {
  /** Reserved, and its cool-off over. */
  const cooled = async () => {
    const p = await start(COOLS);
    await p.ask();
    advance(COOL_OFF_MS);
    return p;
  };
  const later = async (p: Payout) => {
    for (let i = 0; i < 3; i += 1) {
      advance(6 * MIN);
      await p.sweep();
    }
  };

  it('a first call after the cool-off that is refused sends one push; the same refusal answered to the request sends none', async () => {
    const met = await cooled();
    rail.mode = 'refuses';
    await met.sweep();
    expect(await met.live()).toMatchObject({ state: 'failed', failureCode: 'INVALID_PAYEE' });
    expect(await met.told()).toEqual(['INVALID_PAYEE']);
    const answered = await start();
    await expect(answered.ask()).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await answered.live()).toMatchObject({ state: 'failed', failureCode: 'INVALID_PAYEE' });
    await later(met);
    await later(answered);
    expect([await met.told(), await answered.told()]).toEqual([['INVALID_PAYEE'], []]);
    for (const p of [met, answered]) expect(await p.balances()).toEqual({ wallet: FUNDS });
  });

  it.each(['the sweep', 'the request'])('a refusal met by %s, stopped after any write: one push from the next sweep, and none once the notice was taken', async (who) => {
    const seen = new Set<string>();
    for (let n = 1; ; n += 1) {
      const p = who === 'the sweep' ? await cooled() : await start();
      rail.mode = 'refuses';
      const s = service(n);
      await (who === 'the sweep' ? p.sweep(s) : p.ask(s)).catch(() => undefined);
      if (!s.stopped()) break;
      const t = await p.row();
      if (!t || !(await p.journals()).includes('settle:reversal')) continue;
      const taken = (await getMarker(db, 'payout_failed_told', t.id)) !== undefined;
      const before = await p.told();
      seen.add([t.state === 'failed' ? 'failed' : 'returned', ...(taken ? ['taken'] : []), ...(before.length ? ['told'] : [])].join(', '));
      expect(await getMarker(db, 'payout_failed_notice', t.id)).toBe(t.state === 'failed' ? 'notice_due' : undefined);
      await later(p);
      expect(await p.live(), `stopped after write ${n}`).toMatchObject({ state: 'failed', failureCode: 'INVALID_PAYEE' });
      expect(await p.told(), `stopped after write ${n}`).toEqual(taken ? before : ['INVALID_PAYEE']);
    }
    // The sweep's turn has a write after the push, a request's has no push.
    expect([...seen]).toEqual(['returned', 'failed', 'failed, taken', ...(who === 'the sweep' ? ['failed, taken, told'] : [])]);
  }, 60_000);

  it('the sweep takes a notice that is owed 5 minutes after the payout failed, not before', async () => {
    const p = await start();
    await p.ask();
    const spy = vi.spyOn(PayoutService.prototype, 'tellFailed').mockRejectedValueOnce(new Error('stopped'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await p.message('failed');
    spy.mockRestore();
    warn.mockRestore();
    advance(4 * MIN);
    await p.sweep();
    expect(await p.told()).toEqual([]);
    advance(MIN);
    await p.sweep();
    expect(await p.told()).toEqual(['ACCOUNT_CLOSED']);
  });

  it('a status message that fails the payout sends one', async () => {
    const p = await start();
    await p.ask();
    for (let i = 0; i < 2; i += 1) await p.message('failed');
    await later(p);
    expect(await p.told()).toEqual(['ACCOUNT_CLOSED']);
  });

  it('a payout that failed without the marker, and an institution\'s, get none', async () => {
    const p = await stopWhen(SMALL, inState('created'));
    await app.services.transfers.apply((await p.live()).id, 'fail', now, { failureCode: 'PAYOUT_FAILED' });
    const i = await start(SMALL, { institution: true });
    rail.mode = 'refuses';
    await runPayout(service().payouts, i.input, i.key, now).catch(() => undefined);
    expect((await i.live()).state).toBe('failed');
    for (const x of [p, i]) await later(x);
    expect([await p.told(), await i.told()]).toEqual([[], []]);
  });
});

describe('a payout that keeps failing goes to a person once (T-2005, TST-PO-002)', () => {
  /** Every process fails here from now on, with this code. */
  const breaks = (method: 'release_hold' | 'journal' | 'fail') => {
    const e = Object.assign(new Error('a text that stays out of the case'), { code: 'DATABASE_UNAVAILABLE' });
    if (method === 'journal') return vi.spyOn(AccountService.prototype, 'systemAccount').mockRejectedValue(e);
    const apply = TransferService.prototype.apply;
    return vi.spyOn(TransferService.prototype, 'apply').mockImplementation(function (this: TransferService, id, event, at, extra) {
      return event === method ? Promise.reject(e) : apply.call(this, id, event, at, extra);
    });
  };

  it.each(['release_hold', 'journal'] as const)('one that fails at the %s after its cool-off: nothing at 23 hours, one case at 24, none later or after a decision, and it still ends', async (method) => {
    const p = await start(COOLS);
    await p.ask();
    const broken = breaks(method);
    // The cool-off is over: a day that does not count.
    advance(COOL_OFF_MS);
    for (const wait of [0, 23 * HOUR]) {
      advance(wait);
      expect(await p.sweep()).toMatchObject({ error: { code: 'DATABASE_UNAVAILABLE' } });
      expect(await p.cases()).toEqual([]);
    }
    advance(HOUR);
    await p.sweep();
    const { id } = await p.live();
    const one = [{ reason: 'stopped', transferId: id, amount: { minor: '300000', currency: 'ILS' }, provider: 'simulator', code: 'DATABASE_UNAVAILABLE', runbook: 'RUN-01', summary: 'A payout for a person to check (stopped)' }];
    expect(await p.cases()).toEqual(one);
    expect(await rows('select severity, status, dedupe_key from ops.case where dedupe_key = $1', [`payout_outcome_unknown:${id}:stopped`])).toEqual([{ severity: 'high', status: 'open', dedupe_key: `payout_outcome_unknown:${id}:stopped` }]);
    await db.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [`payout_outcome_unknown:${id}:stopped`]);
    for (let i = 0; i < 2; i += 1) {
      advance(DAY);
      await p.sweep();
    }
    expect(await p.cases()).toEqual(one);
    expect(await rows('select status from ops.case where dedupe_key = $1', [`payout_outcome_unknown:${id}:stopped`])).toEqual([{ status: 'resolved' }]);
    broken.mockRestore();
    await p.sweep();
    expect([(await p.live()).state, p.made(), await p.refs()]).toEqual(['pending', 1, 1]);
    await p.message('settled');
    expect((await p.live()).state).toBe('settled');
  });

  it('a wait for the second person does not count, and a hold that comes later opens its own case', async () => {
    const p = await start(600_000n, { institution: true, known: true });
    await runPayout(service().payouts, p.input, p.key, now);
    advance(3 * DAY);
    const { approvals } = app.services;
    await approvals.decide((await approvals.find('payout', (await p.live()).id))!.id, { partyId: uuidv7(), role: 'finance' }, 'approve', now, { expectedKind: 'payout', reason: 'checked' });
    const broken = breaks('journal');
    for (const [wait, cases] of [[0, []], [23 * HOUR, []], [HOUR, ['stopped']]] as const) {
      advance(wait);
      expect(await p.sweep()).toMatchObject({ error: { code: 'DATABASE_UNAVAILABLE' } });
      expect((await p.cases()).map((c) => c['reason'])).toEqual(cases);
    }
    broken.mockRestore();
    rail.mode = 'down';
    await p.sweep();
    advance(31 * MIN);
    expect(await p.sweep()).toMatchObject({ waiting: 'review' });
    expect((await p.cases()).map((c) => c['reason']).sort()).toEqual(['no_answer', 'stopped']);
  });

  it('one whose approval ran out counts from then', async () => {
    const p = await start(600_000n, { institution: true, known: true });
    await runPayout(service().payouts, p.input, p.key, now);
    const broken = breaks('fail');
    advance(7 * DAY + HOUR);
    expect(await p.sweep()).toMatchObject({ error: { code: 'DATABASE_UNAVAILABLE' } });
    expect(await p.cases()).toEqual([]);
    advance(23 * HOUR);
    await p.sweep();
    expect((await p.cases()).map((c) => c['reason'])).toEqual(['stopped']);
    broken.mockRestore();
    await p.sweep();
    expect(await p.live()).toMatchObject({ state: 'failed', failureCode: 'APPROVAL_EXPIRED' });
  });

  it('a run says what the rail said, and nothing when it was not asked', async () => {
    const [asked, tooOld] = [await start(), await start()];
    rail.mode = 'down';
    for (const p of [asked, tooOld]) await p.ask().catch(() => undefined);
    advance(31 * MIN);
    expect(await asked.sweep()).toMatchObject({ waiting: 'review', rail: 'unavailable' });
    advance(13 * HOUR);
    const turn = await tooOld.sweep();
    expect(turn).toMatchObject({ waiting: 'review' });
    expect(turn).not.toHaveProperty('rail');
    // A refusal is an answer, also of a payout held for it.
    const [refusedLater, sent] = [await start(), await stopWhen(SMALL, posted)];
    rail.mode = 'down';
    await refusedLater.ask().catch(() => undefined);
    advance(6 * MIN);
    rail.mode = 'refuses';
    expect(await refusedLater.sweep()).toMatchObject({ waiting: 'review', rail: 'answered' });
    rail.mode = 'up';
    expect(await sent.sweep()).toMatchObject({ transfer: { state: 'submitted' }, rail: 'answered' });
  });

  it('one that ended while its error was handled opens nothing', async () => {
    const p = await start(COOLS);
    await p.ask();
    advance(3 * DAY);
    const read = await p.live();
    await service().payouts.cancel(read.id, p.party, now);
    const s = service();
    vi.spyOn(s.transfers, 'get').mockRejectedValueOnce(new Error('gone'));
    await expect(s.payouts.resume(read, now)).rejects.toThrow('gone');
    expect(await p.cases()).toEqual([]);
  });

  it('one that the rail\'s message ended just before its hold opens nothing, and the payer is not told that it is being checked', async () => {
    const p = await start();
    rail.mode = 'loses';
    await p.ask().catch(() => undefined);
    rail.mode = 'down';
    advance(31 * MIN);
    const s = service();
    const payouts = s.payouts as unknown as { openHeldCase(...a: unknown[]): Promise<boolean> };
    const open = payouts.openHeldCase.bind(payouts);
    const spy = vi.spyOn(payouts, 'openHeldCase').mockImplementationOnce(async (...a) => (await p.message('settled'), open(...a)));
    await p.sweep(s);
    expect(spy).toHaveBeenCalled();
    expect([(await p.live()).state, await p.cases(), await p.told(CHECKING_TEMPLATE)]).toEqual(['settled', [], []]);
  });

  it('a hold names its reason, the last error\'s code and nothing in the rail\'s words', async () => {
    const down = await start();
    rail.mode = 'down';
    await down.ask().catch(() => undefined);
    advance(31 * MIN);
    await down.sweep();
    const refused = await start();
    await refused.ask().catch(() => undefined);
    rail.mode = 'refuses';
    advance(6 * MIN);
    await refused.sweep();
    const about = async (p: Payout) => ({ transferId: (await p.live()).id, amount: { minor: '100000', currency: 'ILS' }, provider: 'simulator', runbook: 'RUN-01' });
    expect(await down.cases()).toEqual([{ ...(await about(down)), reason: 'no_answer', code: 'PROVIDER_UNAVAILABLE', summary: 'A payout for a person to check (no answer)' }]);
    expect(await refused.cases()).toEqual([{ ...(await about(refused)), reason: 'refused_later', code: 'INVALID_PAYEE', summary: 'A payout for a person to check (refused later)' }]);
  });

  it('a refusal of a payout that was paid meanwhile opens its case with the amount and the code', async () => {
    const p = await start();
    const create = vi.spyOn(rail, 'createPayout').mockImplementationOnce(async () => {
      await p.message('settled', `rail-${p.key}`);
      throw new PayoutError('INVALID_PAYEE', 'NAME_MISMATCH');
    });
    expect(await p.ask()).toMatchObject({ state: 'settled' });
    create.mockRestore();
    const { id } = await p.live();
    expect(await rows(`select payload from ops.case where kind = 'payout_webhook_unmatched' and payload->>'transferId' = $1`, [id])).toEqual([{ payload: { provider: 'simulator', reason: 'failed_after_settled', transferId: id, amount: { minor: '100000', currency: 'ILS' }, code: 'INVALID_PAYEE', runbook: 'RUN-01', summary: 'A payout status message for a person to check (failed after settled)' } }]);
  });
});

describe('two runs take the same steps once (T-2005, TST-PO-002)', () => {
  /** A second run comes in before the n-th call to the database of the first. */
  const meet = (n: number, meanwhile: () => Promise<unknown>) => {
    let calls = 0;
    let met = false;
    const step = async () => {
      if ((calls += 1) !== n) return;
      met = true;
      await meanwhile();
    };
    const s = service();
    const base = (s.payouts as unknown as { d: { db: Database } }).d.db;
    const [q, x] = [base.query, base.transaction];
    base.query = (async (t: string, p?: readonly unknown[]) => (await step(), q(t, p))) as typeof db.query;
    base.transaction = (async (fn: Parameters<typeof db.transaction>[0]) => (await step(), x(fn))) as typeof db.transaction;
    return { s, met: () => met };
  };

  it.each([['straight', SMALL], ['cooling off', COOLS]] as const)('%s: a sweep meets another at any statement: neither is refused, one reserve, one payout journal, one payout', async (_name, minor) => {
    for (let n = 1; ; n += 1) {
      const p = await stopWhen(minor, withPayee);
      advance(6 * MIN);
      const m = meet(n, async () => expect((await p.sweep()) ?? {}).not.toHaveProperty('error'));
      expect((await p.sweep(m.s)) ?? {}, `before statement ${n}`).not.toHaveProperty('error');
      if (!m.met()) break;
      if (minor === COOLS) {
        expect([(await p.live()).state, await p.journals()], `before statement ${n}`).toEqual(['pending_hold', ['reserve']]);
        continue;
      }
      advance(6 * MIN);
      await p.sweep();
      await expectSent(p, `before statement ${n}`);
    }
  }, 60_000);
});
