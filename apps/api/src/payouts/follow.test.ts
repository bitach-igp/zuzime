// T-2020 (REQ-PO-002, REQ-LED-001): a payout the bank has is read by the worker until it ends. A final answer goes the way of a status message, so each
// payout ends once and its money moves once, whatever arrives and in whatever order; no other answer ends a payout, and one that stays open goes to a
// person once. A process here stops right after one of its writes. The rail is a stub.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { money, Secret, toWire, uuidv7 } from '@zuz/domain';
import { PayoutError, type NotifySimulator, type Payout as VendorPayout, type PayoutPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { ApprovalService } from '../approvals/service.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import { TransferService } from '../transfers/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { followPayouts } from './follow.ts';
import { COOL_OFF_MS, FAILED_TEMPLATE, PayoutService, runPayout, type PayoutInput } from './service.ts';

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

type Said = Pick<VendorPayout, 'status' | 'failureReason'>;
/** Keeps one payout for each key. A read answers what `says` holds for it, `processing` until then. */
class Rail implements PayoutPort {
  made: { key: string; payoutId: string; amount: VendorPayout['amount']; payee: VendorPayout['payee'] }[] = [];
  says = new Map<string, Said>();
  read: string[] = [];
  /** An answer is lost after the rail took the payout. */
  loses = false;
  /** Runs while a read is under way; what it throws is the read's answer. */
  during: (payoutId: string) => Promise<unknown> = async () => undefined;
  /** What the rail answers in place of the payout it has. */
  answers: (p: VendorPayout) => VendorPayout = (p) => p;
  validatePayee = async () => ({ valid: true, reasons: [] });
  async createPayout(i: Parameters<PayoutPort['createPayout']>[0], key: string) {
    let known = this.made.find((m) => m.key === key);
    if (!known) this.made.push((known = { key, payoutId: `rail-${uuidv7()}`, amount: i.amount, payee: i.payee }));
    if (this.loses) throw new PayoutError('PROVIDER_UNAVAILABLE', 'timeout');
    return { payoutId: known.payoutId, payee: i.payee, amount: i.amount, status: 'processing' as const };
  }
  async getPayout(payoutId: string): Promise<VendorPayout> {
    this.read.push(payoutId);
    await this.during(payoutId);
    const p = this.made.find((m) => m.payoutId === payoutId);
    if (!p) throw new PayoutError('UNKNOWN_PAYOUT', payoutId);
    return this.answers({ payoutId, payee: p.payee, amount: p.amount, status: 'processing', ...this.says.get(payoutId) });
  }
  parseWebhook = async () => { throw new Error('not asked'); };
}
const rail = new Rail();
const down = () => new PayoutError('PROVIDER_UNAVAILABLE', 'the rail says 503 for IL62');
const unknown = () => new PayoutError('UNKNOWN_PAYOUT', 'no such payout');

/** One process, of one market and one bound provider: with `stopAfter`, it stops right after its n-th write. */
function service(o: { stopAfter?: number; provider?: string; market?: 'IL' | 'US' } = {}) {
  let writes = 0;
  let stopped = false;
  const step = async <T,>(writing: boolean, go: () => Promise<T>): Promise<T> => {
    if (stopped) throw new Error('process stopped');
    const out = await go();
    if (writing && (writes += 1) === o.stopAfter) {
      stopped = true;
      throw new Error('process stopped');
    }
    return out;
  };
  const base: Database = { query: (t, p) => step(/^\s*(insert|update)/i.test(t), () => db.query(t, p)), transaction: (fn) => step(true, () => db.transaction(fn)) };
  const s = app.services;
  const ledger = new PostgresLedger(base);
  const [approvals, accounts, transfers] = [new ApprovalService(base), new AccountService(base, ledger), new TransferService(base, o.market ?? 'IL')];
  const noticeGate = { send: ((...a) => (stopped ? Promise.reject(new Error('process stopped')) : s.noticeGate.send(...a))) as typeof s.noticeGate.send };
  return { stopped: () => stopped, payouts: new PayoutService({ db: base, port: rail, ledger, accounts, transfers, approvals, noticeGate, flags, provider: o.provider ?? 'simulator', kyb: s.kybGate, payoutAccounts: s.payoutAccounts, identity: s.identity, staffOf: s.staffOf }) };
}
const follow = (s = service(), outages = 0, limit?: number) => followPayouts(s.payouts, now, outages, limit);

const rows = async <T,>(sql: string, args: unknown[]) => (await db.query<T>(sql, args)).rows;

/** A member with money and one device, or an institution, and the one payout they ask for. */
async function start(minor = SMALL, o: { institution?: boolean } = {}) {
  const party = uuidv7();
  const key = `t2020-${++seq}-payout`;
  const accounts = app.services.accounts;
  const finance = uuidv7();
  if (o.institution) {
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [party]);
    await decideKyb(db, party);
    await verifiedPayoutAccount(db, party, IBAN, 'Yeshivat Example');
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [finance, party]);
  } else {
    await app.services.identity.createUser({ partyId: party, phone: `+97250200${String(1000 + seq)}`, status: 'active', roles: ['member'], createdAt: now.toISOString() });
    await app.services.identity.upsertDevice({ partyId: party, deviceId: `d-${seq}`, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: `ExponentPushToken[t2020-${seq}]` });
  }
  const own = o.institution ? await accounts.institutionAccount(party, 'ILS') : await accounts.memberAccount(party, 'wallet', 'ILS');
  const partner = await accounts.systemAccount('partner_settlement', 'ILS');
  await app.services.ledger.post({ idempotencyKey: `t2020-fund-${party}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: FUNDS }, { accountId: own, currency: 'ILS', amountMinor: -FUNDS }] });
  const payeeId = uuidv7();
  await db.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at, first_settled_at) values ($1, $2, $3, '9999', 'Yeshivat Example', null, $4, $4, $5)`, [payeeId, party, IBAN, now, o.institution ? now : null]);
  const input: PayoutInput = { partyId: party, source: o.institution ? { kind: 'institution', requestedBy: finance, requesterRole: 'finance' } : { kind: 'member' }, payeeId, payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: money(minor, 'ILS'), reference: 'tuition' };
  const live = async () => (await app.services.transfers.byKey(key))!;
  const p = {
    party, key, input, live,
    ask: (s = service()) => runPayout(s.payouts, input, key, now),
    /** Asks for it and, when it cools off, sends it once the wait is over: the rail has it and its reference is recorded. */
    send: async () => {
      if ((await p.ask()).waiting === 'cooling_off') {
        advance(COOL_OFF_MS);
        await p.resume();
      }
      expect(await p.refs()).toBe(1);
      return p;
    },
    /** The worker's turn of what stopped, for this payout alone. */
    resume: async (s = service()) => {
      const [t] = (await s.payouts.resumable(now, 100_000)).filter((x) => x.idempotencyKey === key);
      return t && (await s.payouts.resume(t, now).catch((error: unknown) => ({ error })));
    },
    /** What the worker does for it in one run: what stopped, the reads, the notices. */
    sweep: async (s = service()) => {
      await p.resume(s);
      await followPayouts(s.payouts, now).catch(() => undefined);
      if (s.stopped()) return;
      for (const x of (await s.payouts.failedToBeTold(now, 100_000)).filter((y) => y.idempotencyKey === key)) await s.payouts.tellFailed(x, now);
    },
    payoutId: () => rail.made.find((m) => m.key === key)!.payoutId,
    /** What the rail answers to the next reads. */
    say: (status: Said['status'], failureReason?: string) => void rail.says.set(p.payoutId(), { status, ...(failureReason ? { failureReason } : {}) }),
    message: async (status: 'processing' | 'settled' | 'failed') => service().payouts.applyWebhook({ provider: 'payout', eventId: `evt-${uuidv7()}`, receivedAt: now.toISOString(), signatureOk: true, payload: { idempotencyKey: key, payout: { payoutId: p.payoutId(), status, amount: toWire(input.amount), ...(status === 'failed' ? { failureReason: 'ACCOUNT_CLOSED' } : {}) } } }, now),
    /** A verified message that was kept, as the webhook store keeps one. */
    keep: async (status: 'settled' | 'failed', minorSaid = minor) =>
      void (await db.query(`insert into ops.inbound_event (provider, event_id, received_at, signature_ok, payload, market) values ('payout', $1, $2, true, $3, 'IL')`, [`evt-${uuidv7()}`, now, JSON.stringify({ payout: { payoutId: p.payoutId(), status, amount: toWire(money(minorSaid, 'ILS')), ...(status === 'failed' ? { failureReason: 'ACCOUNT_CLOSED' } : {}) } })])),
    journals: async () => (await rows<{ k: string }>(`select substr(idempotency_key, length($1) + 2) as k from ledger.journal where transfer_id = (select id from ops.transfer where idempotency_key = $1) order by k`, [key])).map((r) => r.k),
    balances: async () => Object.fromEntries((await rows<{ type: string; b: string }>(`select a.type::text as type, b.balance_minor::text as b from ledger.account a join ops.account_balance b on b.account_id = a.id where a.owner_party_id = $1 and b.balance_minor <> 0`, [party])).map((r) => [r.type, -BigInt(r.b)])),
    refs: async () => (await rows('select 1 from ops.external_ref where entity_type = $1 and entity_id = $2', ['transfer', (await live()).id])).length,
    /** How often it reached an end. */
    ends: async () => (await rows(`select 1 from ops.transfer_event where transfer_id = $1 and to_state in ('settled', 'failed', 'cancelled')`, [(await live()).id])).length,
    cases: async () => (await rows<{ payload: Record<string, unknown> }>(`select payload from ops.case where kind = 'payout_outcome_unknown' and payload->>'transferId' = $1`, [(await live()).id])).map((r) => r.payload),
    disagreements: async () => (await rows<{ payload: Record<string, unknown> }>(`select payload from ops.case where kind = 'payout_webhook_unmatched' and payload->>'transferId' = $1`, [(await live()).id])).map((r) => r.payload['reason']),
    told: async () => {
      const { id } = await live();
      return (host.simulators.notify as NotifySimulator).sent.filter((m) => m.template === FAILED_TEMPLATE && m.data['transferId'] === id).map((m) => m.data['reason']);
    },
    reads: () => rail.read.filter((id) => id === p.payoutId()).length,
  };
  return p;
}
type Payout = Awaited<ReturnType<typeof start>>;

const own = (p: Payout) => (p.input.source.kind === 'institution' ? 'institution_master' : 'wallet');
const state = async (p: Payout) => (await p.live()).state;
/** Ended paid: once, with an empty reserve and nothing for a person. */
async function expectPaid(p: Payout, note = ''): Promise<void> {
  expect([await state(p), await p.ends()], note).toEqual(['settled', 1]);
  expect((await p.journals()).filter((k) => k.includes('settle')), note).toEqual(['settle']);
  expect(await p.balances(), note).toEqual({ [own(p)]: FUNDS - p.input.amount.minor });
  expect([await p.cases(), await p.disagreements(), await p.told()], note).toEqual([[], [], []]);
}
/** Ended unpaid: once, the money back where it came from. */
async function expectReturned(p: Payout, note = ''): Promise<void> {
  expect(await p.live(), note).toMatchObject({ state: 'failed', failureCode: 'ACCOUNT_CLOSED' });
  expect(await p.ends(), note).toBe(1);
  expect((await p.journals()).filter((k) => k.startsWith('settle')), note).toEqual(['settle', 'settle:reversal']);
  expect(await p.balances(), note).toEqual({ [own(p)]: FUNDS });
  expect(await p.cases(), note).toEqual([]);
}
/** Still open, with the money where the send left it. */
async function expectOpen(p: Payout, note = ''): Promise<void> {
  expect(['submitted', 'pending'], note).toContain(await state(p));
  expect([await p.ends(), await p.balances(), await p.told()], note).toEqual([0, { [own(p)]: FUNDS - p.input.amount.minor }, []]);
  expect((await p.journals()).filter((k) => k.includes('settle')), note).toEqual(['settle']);
}

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  // Members in `identity.user_account`, where a payout's reversal reads their status.
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  app = createApp({ pii, identity: new PostgresIdentityRepository(db, pii), db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags });
}, 60_000);
afterAll(async () => db.close());
beforeEach(async () => {
  // Each test reads its own payouts only: those of the tests before are moved out of this market.
  await db.query(`update ops.transfer set market = 'US' where kind = 'payout' and market = 'IL'`);
  Object.assign(rail, { loses: false, during: async () => undefined, answers: (p: VendorPayout) => p });
  rail.read.length = 0;
  on = true;
});

describe('the worker follows a payout the bank has (T-2020, TST-PO-002)', () => {
  const three = async () => [await (await start(SMALL)).send(), await (await start(COOLS)).send(), await (await start(SMALL, { institution: true })).send()];

  it.each([true, false])('the message never comes, payouts.nium %s: a read settles a straight payout, one that cooled off and an institution\'s, each once', async (flag) => {
    const all = await three();
    for (const p of all) p.say('settled');
    on = flag;
    advance(10 * MIN);
    expect(await follow()).toEqual({ read: 3, ended: 3, cases: 0, errors: [] });
    for (const p of all) await expectPaid(p);
    advance(2 * HOUR);
    expect((await follow()).read).toBe(0);
  });

  it.each([true, false])('failed by a read, payouts.nium %s: the money is back once, the state and code are those a message gives, one push to a member and none for an institution', async (flag) => {
    const told = await (await start(SMALL)).send();
    await told.message('failed');
    const all = await three();
    for (const p of all) p.say('failed', 'ACCOUNT_CLOSED');
    on = flag;
    advance(10 * MIN);
    expect(await follow()).toEqual({ read: 3, ended: 3, cases: 0, errors: [] });
    const view = async (p: Payout) => (await service().payouts.view(await p.live())).state;
    for (const p of all) {
      await expectReturned(p);
      expect(await view(p)).toBe(await view(told));
      expect(await p.told()).toEqual(own(p) === 'wallet' ? ['ACCOUNT_CLOSED'] : []);
    }
    advance(2 * HOUR);
    for (const p of all) await p.sweep();
    for (const p of all) expect((await p.told()).length).toBe(own(p) === 'wallet' ? 1 : 0);
  });

  it('a stop between the reference and the answer is finished', async () => {
    const seen: string[] = [];
    for (let n = 1; n < 40; n += 1) {
      const p = await start(SMALL);
      const s = service({ stopAfter: n });
      await p.ask(s).catch(() => undefined);
      if (!s.stopped()) break;
      if ((await app.services.transfers.byKey(p.key)) === undefined || (await p.refs()) === 0) continue;
      seen.push(await state(p));
      p.say('settled');
      advance(10 * MIN);
      // Recorded as sent by this run, and read once its row has not changed for 10 minutes.
      await p.sweep();
      advance(10 * MIN);
      await p.sweep();
      await expectPaid(p, `stopped after write ${n}`);
    }
    expect(seen).toContain('created');
  }, 60_000);

  it.each([SMALL, COOLS])('a stop anywhere between the return of %s and its end is finished: the money back once, at most one push', async (minor) => {
    let between = 0;
    for (let n = 1; n < 40; n += 1) {
      const p = await (await start(minor)).send();
      p.say('failed', 'ACCOUNT_CLOSED');
      advance(10 * MIN);
      const s = service({ stopAfter: n });
      await follow(s).catch(() => undefined);
      if (!s.stopped()) break;
      const returned = (await p.journals()).includes('settle:reversal') && (await state(p)) !== 'failed';
      if (returned) between += 1;
      advance(HOUR);
      await p.sweep();
      await p.sweep();
      expect([await state(p), await p.ends(), await p.balances()], `stopped after write ${n}`).toEqual(['failed', 1, { wallet: FUNDS }]);
      expect((await p.journals()).filter((k) => k.startsWith('settle')), `stopped after write ${n}`).toEqual(['settle', 'settle:reversal']);
      expect((await p.told()).length, `stopped after write ${n}`).toBeLessThanOrEqual(1);
      if (returned) expect((await p.told()).length, `stopped after write ${n}`).toBe(1);
    }
    expect(between).toBeGreaterThan(0);
  }, 60_000);

  it('one whose run stopped before the journal was noted on the row has it noted when a read ends it', async () => {
    let seen = false;
    for (let n = 1; n < 40 && !seen; n += 1) {
      const p = await start(COOLS);
      await p.ask();
      advance(COOL_OFF_MS);
      const s = service({ stopAfter: n });
      await p.ask(s).catch(() => undefined);
      if (!s.stopped()) break;
      const t = await p.live();
      if (t.state !== 'pending' || t.journalId || (await p.refs()) === 0) continue;
      seen = true;
      p.say('settled');
      advance(10 * MIN);
      await follow();
      await expectPaid(p);
      expect((await p.live()).journalId).toBeDefined();
    }
    expect(seen).toBe(true);
  }, 60_000);

  it('a held payout that a message named is followed, with the one case of its hold', async () => {
    const p = await start(SMALL);
    rail.loses = true;
    await p.ask().catch(() => undefined);
    advance(35 * MIN);
    await p.resume();
    expect((await p.cases()).map((c) => c['reason'])).toEqual(['no_answer']);
    await p.message('processing');
    p.say('settled');
    advance(HOUR);
    expect(await follow()).toMatchObject({ read: 1, ended: 1, cases: 0 });
    expect([await state(p), await p.ends(), (await p.cases()).length]).toEqual(['settled', 1, 1]);
  });

  it.each(['settled', 'failed'] as const)('%s: the message after the read, and the read after the message, change nothing', async (status) => {
    const [first, second] = [await (await start(COOLS)).send(), await (await start(COOLS)).send()];
    for (const p of [first, second]) p.say(status, status === 'failed' ? 'ACCOUNT_CLOSED' : undefined);
    advance(10 * MIN);
    // The message of the second arrives while it is being read.
    rail.during = async (id) => (id === second.payoutId() ? second.message(status) : undefined);
    await follow();
    await first.message(status);
    for (const p of [first, second]) {
      if (status === 'settled') await expectPaid(p);
      else {
        await expectReturned(p);
        expect((await p.told()).length).toBe(1);
      }
      expect(await p.disagreements()).toEqual([]);
    }
  });

  it.each([['settled', 'failed', 'failed_after_settled'], ['failed', 'settled', 'paid_after_ended']] as const)('%s and then %s, the message after the read or during it: the first end stands, with one case', async (kept, other, reason) => {
    for (const during of [false, true]) {
      const p = await (await start(SMALL)).send();
      advance(10 * MIN);
      if (during) {
        // The message is the first to be recorded.
        p.say(other, other === 'failed' ? 'ACCOUNT_CLOSED' : undefined);
        rail.during = async () => p.message(kept);
        await follow();
        rail.during = async () => undefined;
        await p.message(other);
      } else {
        p.say(kept, kept === 'failed' ? 'ACCOUNT_CLOSED' : undefined);
        await follow();
        await p.message(other);
        await p.message(other);
      }
      expect([await state(p), await p.ends(), await p.disagreements()], `during ${during}`).toEqual([kept, 1, [reason]]);
      expect(await p.balances(), `during ${during}`).toEqual({ wallet: kept === 'failed' ? FUNDS : FUNDS - SMALL });
    }
  });

  it.each([SMALL, COOLS])('failed by a read on a closed account (%s): nothing goes back, it stays open and held for staff with one case and no notice, and a later paid answer settles it', async (minor) => {
    const p = await (await start(minor)).send();
    // Closure waits for an open payout (T-1925): this is an account that is closed all the same.
    await db.query(`update identity.user_account set status = 'closed' where party_id = $1`, [p.party]);
    const journals = await p.journals();
    const balances = await p.balances();
    p.say('failed', 'ACCOUNT_CLOSED');
    advance(10 * MIN);
    expect(await follow()).toEqual({ read: 1, ended: 0, cases: 0, errors: [] });
    const kept = async (note: string) => {
      await expectOpen(p, note);
      expect([await p.journals(), await p.balances()], note).toEqual([journals, balances]);
      expect((await p.cases()).map((c) => c['reason']), note).toEqual(['account_closed']);
      expect([await service().payouts.isHeld(await p.live()), await p.told()], note).toEqual([true, []]);
    };
    await kept('the first read');
    // The sweep leaves it; it is still read, and a second failure answer changes nothing.
    advance(HOUR);
    expect(await p.resume()).toBeUndefined();
    expect(await follow()).toEqual({ read: 1, ended: 0, cases: 0, errors: [] });
    await kept('the second read');
    p.say('settled');
    advance(HOUR);
    expect(await follow()).toEqual({ read: 1, ended: 1, cases: 0, errors: [] });
    expect([await state(p), await p.ends(), await p.journals(), await p.balances()]).toEqual(['settled', 1, journals, balances]);
  });

  it('a kept final message is applied when the provider still says processing, and one of another amount is not', async () => {
    const [paid, returned, other] = [await (await start(SMALL)).send(), await (await start(SMALL)).send(), await (await start(SMALL)).send()];
    await paid.keep('settled');
    await returned.keep('failed');
    await other.keep('settled', SMALL + 1n);
    advance(10 * MIN);
    expect(await follow()).toEqual({ read: 3, ended: 2, cases: 0, errors: [] });
    await expectPaid(paid);
    await expectReturned(returned);
    await expectOpen(other);
  });

  it('nothing at 9 minutes and a read at 10; every 10 minutes in the first hour, then each hour', async () => {
    const p = await (await start(SMALL)).send();
    const at = async (minute: number, reads: number, from: number) => {
      now = new Date(from + minute * MIN);
      await follow();
      expect(p.reads(), `at minute ${minute}`).toBe(reads);
    };
    const sent = now.getTime();
    await at(9, 0, sent);
    await at(10, 1, sent);
    await at(19, 1, sent);
    for (const [minute, reads] of [[20, 2], [30, 3], [40, 4], [50, 5], [60, 5], [109, 5], [110, 6], [169, 6], [170, 7]] as const) await at(minute, reads, sent);
  });

  it('least recently asked first: with a limit of 2 and three open payouts the third is read next, and one that throws does not stop the next', async () => {
    const all = [await (await start(SMALL)).send(), await (await start(SMALL)).send(), await (await start(SMALL)).send()];
    const [a, b, c] = all.map((p) => p.payoutId());
    advance(10 * MIN);
    rail.during = async (id) => {
      if (id === a) throw new Error('broken');
    };
    expect(await follow(service(), 0, 2)).toEqual({ read: 2, ended: 0, cases: 0, errors: [{ transferId: (await all[0]!.live()).id, error: 'broken' }] });
    expect(rail.read).toEqual([a, b]);
    advance(10 * MIN);
    rail.read.length = 0;
    await follow(service(), 0, 2);
    expect(rail.read).toEqual([c, a]);
  });

  it('three outages in a row, counted with those of the sends, end the reads; an answer starts the count again', async () => {
    const all: Payout[] = [];
    for (let i = 0; i < 6; i += 1) all.push(await (await start(SMALL)).send());
    const ids = all.map((p) => p.payoutId());
    advance(10 * MIN);
    rail.during = async () => {
      throw down();
    };
    const out = await follow(service(), 1);
    expect(rail.read).toEqual(ids.slice(0, 2));
    expect(out.errors.map((e) => e.error)).toEqual(['PROVIDER_UNAVAILABLE', 'PROVIDER_UNAVAILABLE']);
    expect((await follow(service(), 3)).read).toBe(0);
    // Those not read are not marked: they come first.
    rail.read.length = 0;
    await follow();
    expect(rail.read).toEqual(ids.slice(2, 5));
    // An unknown reference is an answer, and so is a status: two outages on each side of one never make three. The one never asked comes first here.
    for (const [third, order] of [[1, [5, 0, 1, 2, 3, 4]], [2, [0, 1, 2, 3, 4, 5]]] as const) {
      advance(HOUR);
      rail.read.length = 0;
      rail.during = async (id) => {
        if (id === ids[third] && third === 1) throw unknown();
        if (id !== ids[third] && id !== ids[order[5]]) throw down();
      };
      await follow();
      expect(rail.read).toEqual(order.map((i) => ids[i]));
    }
  });

  it('a payout of another market is not read', async () => {
    const p = await (await start(SMALL)).send();
    advance(10 * MIN);
    await follow(service({ market: 'US' }));
    expect(p.reads()).toBe(0);
    await follow();
    expect(p.reads()).toBe(1);
  });
});

describe('a payout that reading does not end (T-2020)', () => {
  const caseOf = async (p: Payout, reason: string, extra: Record<string, unknown> = {}) => ({
    reason, transferId: (await p.live()).id, amount: toWire(p.input.amount), provider: 'simulator', reference: p.payoutId(), runbook: 'RUN-01', summary: `A payout for a person to check (${reason.replace(/_/g, ' ')})`, ...extra,
  });

  it('not final: no case at 4 days, one at 5, with these fields and no other; none on later runs or after a decision', async () => {
    const p = await (await start(SMALL)).send();
    advance(4 * DAY);
    expect((await follow()).cases).toBe(0);
    advance(DAY - MIN);
    await follow();
    expect(await p.cases()).toEqual([]);
    advance(HOUR);
    expect(await follow()).toMatchObject({ read: 1, cases: 1, ended: 0 });
    expect(await p.cases()).toEqual([await caseOf(p, 'not_final')]);
    advance(HOUR);
    expect(await follow()).toMatchObject({ read: 1, cases: 0 });
    await db.query(`update ops.case set status = 'resolved' where payload->>'transferId' = $1`, [(await p.live()).id]);
    advance(DAY);
    expect(await follow()).toMatchObject({ read: 1, cases: 0 });
    expect(await p.cases()).toHaveLength(1);
    await expectOpen(p);
    // The reads go on, and the end is recorded when the rail has it.
    p.say('settled');
    advance(HOUR);
    await follow();
    expect([await state(p), await p.ends()]).toEqual(['settled', 1]);
  });

  it('a payout whose reads keep failing for 5 days has its case too, with the code of the error', async () => {
    const p = await (await start(SMALL)).send();
    rail.during = async () => {
      throw down();
    };
    advance(4 * DAY);
    await follow();
    expect(await p.cases()).toEqual([]);
    advance(DAY);
    expect((await follow()).cases).toBe(1);
    expect(await p.cases()).toEqual([await caseOf(p, 'not_final', { code: 'PROVIDER_UNAVAILABLE' })]);
    await expectOpen(p);
  });

  it('a reference the provider does not know: no case at 23 hours, one at 24, no money moved and nothing sent again', async () => {
    const p = await (await start(SMALL)).send();
    rail.during = async () => {
      throw unknown();
    };
    advance(23 * HOUR);
    expect(await follow()).toEqual({ read: 1, ended: 0, cases: 0, errors: [] });
    advance(HOUR);
    const made = rail.made.length;
    expect(await follow()).toMatchObject({ read: 1, cases: 1 });
    expect(await p.cases()).toEqual([await caseOf(p, 'unknown_reference', { code: 'UNKNOWN_PAYOUT' })]);
    await expectOpen(p);
    await p.sweep();
    expect(rail.made.length).toBe(made);
  });

  it('a reference at another provider only is not read: one case at 24 hours, and the payout ends once that provider is bound again', async () => {
    const p = await (await start(SMALL)).send();
    p.say('settled');
    const other = () => service({ provider: 'nium' });
    advance(23 * HOUR);
    expect(await follow(other())).toEqual({ read: 0, ended: 0, cases: 0, errors: [] });
    advance(HOUR);
    expect(await follow(other())).toMatchObject({ read: 0, cases: 1 });
    advance(HOUR);
    expect(await follow(other())).toMatchObject({ read: 0, cases: 0 });
    expect(await p.cases()).toEqual([await caseOf(p, 'other_provider')]);
    await expectOpen(p);
    advance(HOUR);
    expect(await follow()).toMatchObject({ read: 1, ended: 1 });
    expect([await state(p), await p.ends(), (await p.cases()).length]).toEqual(['settled', 1, 1]);
  });

  it.each([
    ['amount', (p: VendorPayout) => ({ ...p, amount: money(p.amount.minor + 1n, 'ILS') })],
    ['currency', (p: VendorPayout) => ({ ...p, amount: money(p.amount.minor, 'USD') })],
    ['payout id', (p: VendorPayout) => ({ ...p, payoutId: 'another' })],
  ])('an answer with another %s: one case at once and nothing applied, a kept message neither', async (_what, answers) => {
    const [settled, failed] = [await (await start(SMALL)).send(), await (await start(SMALL)).send()];
    settled.say('settled');
    failed.say('failed', 'ACCOUNT_CLOSED');
    await settled.keep('settled');
    rail.answers = answers;
    advance(10 * MIN);
    expect(await follow()).toEqual({ read: 2, ended: 0, cases: 2, errors: [] });
    for (const p of [settled, failed]) {
      expect(await p.cases()).toEqual([await caseOf(p, 'answer_differs')]);
      await expectOpen(p);
    }
  });

  it('one that ended while it was read opens nothing', async () => {
    const p = await (await start(SMALL)).send();
    rail.answers = (a) => ({ ...a, payoutId: 'another' });
    rail.during = async () => p.message('failed');
    advance(10 * MIN);
    expect(await follow()).toMatchObject({ read: 1, cases: 0 });
    expect(await p.cases()).toEqual([]);
    await expectReturned(p);
  });

  it('a payout that was held before has that case and gets no second one', async () => {
    const p = await start(SMALL);
    rail.loses = true;
    await p.ask().catch(() => undefined);
    advance(35 * MIN);
    await p.resume();
    await p.message('processing');
    advance(6 * DAY);
    expect(await follow()).toMatchObject({ read: 1, cases: 0 });
    rail.answers = (a) => ({ ...a, payoutId: 'another' });
    advance(HOUR);
    expect(await follow()).toMatchObject({ read: 1, cases: 0 });
    expect((await p.cases()).map((c) => c['reason'])).toEqual(['no_answer']);
  });
});
