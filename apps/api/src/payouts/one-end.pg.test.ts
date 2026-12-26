// T-1997 on real Postgres (REQ-PO-001, REQ-PO-002, REQ-LED-001): two messages for one payout, on two connections as `club_app`, end it once, with
// its journals, its reserve and its cases agreeing with that end. PGlite is one connection and cannot overlap them. One side is parked right after
// it locked the payout's row (its first lock, its second, and so on) until the other is seen waiting for it (bounded, never slept for); then both
// run on. The same without a park, many at once, beside a second payout of the same purse and beside the member's account closure.
// T-2163 (TST-PO-002, TST-LED-001): the same for a held payout that two finance members end: their approval against the bank's answer, and
// two approvals at once. One end, one payout journal.
// Runs only when TEST_PG_URL (owner: seeds, the wait, the reads) and TEST_PG_URL_APP (`club_app`: the services under test) both name a
// migrated Postgres 16. Every party and key is random per run. The rail is a stub in this file: nothing here reaches a host.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, toWire, uuidv7 } from '@zuz/domain';
import type { PayoutPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { PayoutEnds, type Outcome, type PayoutEnd } from '../admin/payout-end.ts';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { decideKyb, verifiedPayoutAccount } from '../test-institution.ts';
import { TransferService } from '../transfers/service.ts';
import { NoticeGate } from '../notify/gate.ts';
import { COOL_OFF_MS, PayoutService, runPayout, type PayoutInput } from './service.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && appUrl ? describe : describe.skip;
const T0 = new Date('2026-12-01T09:00:00Z');
const DUE = new Date(T0.getTime() + COOL_OFF_MS + 60_000);
/** Past the seven days an approval waits. */
const LATE = new Date(DUE.getTime() + 8 * 86_400_000);
const FUNDS = 1_000_000n;
const IBAN = 'IL620108000000099999999';
/** Above the waits of a test and its seeding. */
const TEST_MS = 60_000;
const rnd = () => randomBytes(6).toString('hex');
const ROW_LOCK = /^select (\*|state) from ops\.transfer where id = \$1 for update$/;

/** Parks right after the n-th lock of the payout's row was granted, until `release`. */
function park(nth: number) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  let locks = 0;
  const after = async (sql: string): Promise<void> => {
    if (!ROW_LOCK.test(sql) || (locks += 1) !== nth) return;
    enter();
    await gate;
  };
  return { entered, release, after, held: () => locks >= nth };
}
/** The pool as one process sees it: every statement and transaction carries its name, and a lock that is not granted in time is an error. */
const side = (base: Database, name: string, after: (sql: string) => Promise<void> = async () => undefined): Database => {
  const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
    base.transaction(async (raw) => {
      await raw.query(`set local lock_timeout = '15s'`);
      await tagTransaction(raw, name);
      return fn({
        query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
          const r = await raw.query<R>(t, p);
          await after(t);
          return r;
        },
      });
    });
  return { transaction, query: (t, p) => transaction((tx) => tx.query(t, p)) };
};

run('two messages for one payout take turns on real Postgres', { timeout: TEST_MS }, () => {
  let owner: PgDatabase;
  let appDb: PgDatabase;
  let host: SimulatorHost;
  let signingKey: Awaited<ReturnType<typeof generateSigningKey>>;
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'payouts.nium': true });

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    appDb = createPgDatabase(appUrl!, { max: 12, statementTimeoutMs: 20_000 });
    expect((await appDb.query<{ u: string }>('select current_user as u')).rows[0]!.u).toBe('club_app');
    host = new SimulatorHost();
    freshSimulatorIds([host]);
    signingKey = await generateSigningKey();
  }, 90_000);
  afterAll(async () => { await owner.close(); await appDb.close(); });

  const appOn = (db: Database): App => createApp({ db, registry: host.registry, market: 'IL', signingKey, issuer: 'https://api.zuz.example', clock: () => DUE, flags, pii, identity: new PostgresIdentityRepository(db, pii) });

  type Who = 'member' | 'institution';
  async function fund(who: Who, minor = FUNDS): Promise<string> {
    const party = uuidv7();
    if (who === 'institution') {
      await owner.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [party]);
      await decideKyb(owner, party);
      await verifiedPayoutAccount(owner, party, IBAN, 'Yeshivat Example');
      await owner.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [uuidv7(), party]);
    }
    else await new PostgresIdentityRepository(owner, pii).createUser({ partyId: party, phone: `+9725${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`, status: 'active', roles: [], createdAt: T0.toISOString() });
    const ledger = new PostgresLedger(owner);
    const accounts = new AccountService(owner, ledger);
    if (who === 'member') await accounts.provisionMember(party);
    const own = who === 'institution' ? await accounts.institutionAccount(party, 'ILS') : await accounts.memberAccount(party, 'wallet', 'ILS');
    const partner = await accounts.systemAccount('partner_settlement', 'ILS');
    await ledger.post({ idempotencyKey: `t1997-fund-${party}`, kind: 'deposit', postings: [{ accountId: partner, currency: 'ILS', amountMinor: minor }, { accountId: own, currency: 'ILS', amountMinor: -minor }] });
    await owner.query(`insert into ops.payee (id, party_id, iban, iban_last4, name, bank_code, validated_at, created_at) values ($1, $2, $3, '9999', 'Yeshivat Example', null, $4, $4)`, [uuidv7(), party, IBAN, T0]);
    return party;
  }
  const balances = async (party: string) => Object.fromEntries((await owner.query<{ type: string; b: string }>(`select a.type::text as type, b.balance_minor::text as b from ledger.account a join ops.account_balance b on b.account_id = a.id where a.owner_party_id = $1 and b.balance_minor <> 0`, [party])).rows.map((r) => [r.type, -BigInt(r.b)]));

  /** `begun`: an institution's payout whose run stopped before its requester's approval was written. */
  type Setup = 'straight' | 'cooling' | 'reserved' | 'waiting' | 'sent' | 'begun';
  type Msg = 'run' | 'send' | 'cancel' | 'approve' | 'reject' | 'expire' | 'settled' | 'failed';
  async function start(who: Who, setup: Setup, on?: { party: string; amount: bigint }) {
    const party = on?.party ?? (await fund(who));
    const key = `t1997-${rnd()}`;
    const payeeId = (await owner.query<{ id: string }>('select id from ops.payee where party_id = $1', [party])).rows[0]!.id;
    const amount = on?.amount ?? (setup === 'waiting' ? 600_000n : setup === 'straight' || setup === 'begun' ? 100_000n : 300_000n);
    const finance = { partyId: uuidv7(), role: 'finance' as const };
    const asker = (await owner.query<{ party_id: string }>('select party_id from org.staff where institution_id = $1', [party])).rows[0]?.party_id;
    const input: PayoutInput = { partyId: party, source: who === 'institution' ? { kind: 'institution', requestedBy: asker!, requesterRole: 'finance' } : { kind: 'member' }, payeeId, payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: money(amount, 'ILS'), reference: 'tuition' };
    const payoutId = `rail-${key}`;
    let asked = 0;
    const heard = new Set<'settled' | 'failed'>();
    const port: PayoutPort = {
      validatePayee: async () => ({ valid: true, reasons: [] }),
      createPayout: async (i) => ((asked += 1), { payoutId, payee: i.payee, amount: i.amount, status: 'processing' }),
      getPayout: async () => { throw new Error('not asked'); },
      parseWebhook: async () => { throw new Error('not asked'); },
    };
    const base = appOn(appDb).services;
    const service = (db: Database) => {
      const ledger = new PostgresLedger(db);
      const approvals = new ApprovalService(db);
      return { approvals, payouts: new PayoutService({ db, port, ledger, accounts: new AccountService(db, ledger), transfers: new TransferService(db, 'IL'), approvals, noticeGate: new NoticeGate({ db, identity: base.identity, port: host.simulators.notify, optOuts: { isOptedOut: async () => false }, clock: () => T0 }), flags, provider: 'simulator', kyb: base.kybGate, payoutAccounts: base.payoutAccounts, identity: base.identity, staffOf: base.staffOf }) };
    };
    const row = async () => (await new TransferService(owner, 'IL').byKey(key))!;
    const drive = (db: Database, at: Date) => runPayout(service(db).payouts, input, key, at);
    const decide = async (db: Database, decision: 'approve' | 'reject') => {
      const s = service(db);
      const t = await row();
      if (who === 'institution') return s.payouts.decide(t.id, party, finance, decision, DUE, decision === 'reject' ? 'wrong payee' : undefined);
      await s.approvals.decide((await s.approvals.find('payout', t.id))!.id, finance, decision, DUE, { expectedKind: 'payout', reason: 'checked' });
      return drive(db, DUE);
    };
    const word = async (db: Database, status: 'settled' | 'failed') => {
      if (!asked) return undefined;
      heard.add(status);
      return service(db).payouts.applyWebhook({ provider: 'payout', eventId: `evt-${rnd()}`, receivedAt: DUE.toISOString(), signatureOk: true, payload: { idempotencyKey: key, payout: { payoutId, status, amount: toWire(input.amount), ...(status === 'failed' ? { failureReason: 'ACCOUNT_CLOSED' } : {}) } } }, DUE);
    };
    const act = async (msg: Msg, db: Database): Promise<unknown> => {
      if (msg === 'run') return drive(db, T0);
      if (msg === 'send') return drive(db, DUE);
      if (msg === 'expire') return drive(db, LATE);
      if (msg === 'cancel') return service(db).payouts.cancel((await row()).id, party, DUE);
      if (msg === 'approve' || msg === 'reject') return decide(db, msg);
      return word(db, msg);
    };
    if (setup === 'cooling') {
      const s = service(owner).payouts;
      await s.coolOff(await s.begin(input, key, T0), T0);
    } else if (setup === 'begun') {
      const s = service(owner);
      s.approvals.request = async () => { throw new Error('stopped'); };
      await expect(s.payouts.begin(input, key, T0)).rejects.toThrow('stopped');
    } else await drive(owner, T0);
    if (setup === 'waiting' || setup === 'sent') await drive(owner, DUE);
    expect((await row()).state).toBe({ straight: 'submitted', cooling: 'pending_hold', reserved: 'pending_hold', waiting: 'pending', sent: 'pending', begun: 'created' }[setup]);
    /** What the two left with the rail is paid; then the payout has ended, once, and everything agrees with that end. */
    const expectEnd = async (alone = true): Promise<string> => {
      const s = service(owner).payouts;
      const at = new Date((setup === 'waiting' ? LATE : DUE).getTime() + 10 * 60_000);
      if (!['settled', 'failed', 'cancelled'].includes((await row()).state)) await runPayout(s, input, key, at);
      if (!['settled', 'failed', 'cancelled'].includes((await row()).state)) await word(owner, 'settled');
      const t = await row();
      expect(['settled', 'failed', 'cancelled']).toContain(t.state);
      const paid = t.state === 'settled';
      const mine = who === 'institution' ? 'institution_master' : 'wallet';
      const history = (await owner.query<{ n: number }>(`select count(*)::int as n from ops.transfer_event where transfer_id = $1 and to_state in ('settled', 'failed', 'cancelled')`, [t.id])).rows[0]!.n;
      expect(history).toBe(1);
      const net = Object.fromEntries((await owner.query<{ type: string; n: string }>(`select a.type::text as type, sum(p.amount_minor)::text as n from ledger.posting p join ledger.account a on a.id = p.account_id join ledger.journal j on j.id = p.journal_id where j.transfer_id = $1 group by 1 having sum(p.amount_minor) <> 0`, [t.id])).rows.map((r) => [r.type, BigInt(r.n)]));
      expect(net).toEqual(paid ? { [mine]: amount, partner_settlement: -amount } : {});
      if (alone) expect(await balances(party)).toEqual({ [mine]: paid ? FUNDS - amount : FUNDS });
      const cases = (await owner.query<{ reason: string }>(`select payload->>'reason' as reason from ops.case where kind = 'payout_webhook_unmatched' and payload->>'payoutId' = $1`, [payoutId])).rows.map((r) => r.reason);
      expect(cases).toEqual(paid ? (heard.has('failed') ? ['failed_after_settled'] : []) : heard.has('settled') ? ['paid_after_ended'] : []);
      if (t.state === 'cancelled' || t.failureCode === 'REJECTED' || t.failureCode === 'APPROVAL_EXPIRED') expect(asked).toBe(0);
      return t.state;
    };
    const ends = (db: Database) => {
      const s = service(db);
      return new PayoutEnds({ db, approvals: s.approvals, audit: new AuditService(db), payouts: s.payouts, transfers: new TransferService(db, 'IL') });
    };
    /** The institution's request again under its key, and the worker's turn for the payout. */
    const repeat = (db: Database, at: Date) => service(db).payouts.request(party, { payee: { iban: IBAN, name: 'Yeshivat Example' }, amount: toWire(input.amount), reference: input.reference }, key, at, input.source);
    const sweep = async (db: Database, at: Date) => service(db).payouts.resume(await row(), at);
    return { act, expectEnd, ends, row, party, amount, heard, payouts: () => service(owner).payouts, repeat, sweep, asked: () => asked };
  }
  /** A sent payout, held as unconfirmed, with one finance member's proposal for it. */
  async function proposed(who: Who, setup: 'straight' | 'sent', outcome: Outcome) {
    const l = await start(who, setup);
    const t = await l.row();
    await l.payouts().openHeldCase(t, 'not_final', DUE);
    await putMarker(owner, { kind: 'payout_unconfirmed', subjectId: t.id, value: 'held' });
    const body = outcome === 'paid' ? { outcome, reference: 'FT 2026/12.7', paidOn: '2026-12-02' } : { outcome };
    const finance = () => ({ partyId: uuidv7(), role: 'finance', subject: `finance-${rnd()}` });
    const p: PayoutEnd = await l.ends(owner).propose(t.id, body, `t2163-${rnd()}`, finance(), DUE);
    const approve = (db: Database) => l.ends(db).approve(t.id, p.id, finance(), DUE);
    /** The payout ended once, by hand or by the bank, and its journals, its accounts and its cases agree with that end. */
    const expectHandEnd = async (handWon: boolean): Promise<void> => {
      const now = await l.row();
      const state = handWon ? (outcome === 'paid' ? 'settled' : 'failed') : l.heard.has('settled') ? 'settled' : 'failed';
      expect(now.state).toBe(state);
      expect((await owner.query<{ n: number }>(`select count(*)::int as n from ops.transfer_event where transfer_id = $1 and to_state in ('settled', 'failed', 'cancelled')`, [t.id])).rows[0]!.n).toBe(1);
      const keys = (await owner.query<{ key: string }>('select idempotency_key as key from ledger.journal where transfer_id = $1', [t.id])).rows.map((r) => r.key.slice(t.idempotencyKey.length + 1));
      expect(keys.filter((k) => k === 'settle')).toHaveLength(1);
      expect(keys.filter((k) => k === 'settle:reversal')).toHaveLength(state === 'settled' ? 0 : 1);
      const mine = who === 'institution' ? 'institution_master' : 'wallet';
      expect(await balances(l.party)).toEqual({ [mine]: state === 'settled' ? FUNDS - l.amount : FUNDS });
      const request = (await owner.query<{ status: string }>('select status from ops.approval_request where id = $1', [p.id])).rows[0]!.status;
      expect(request).toBe(handWon ? 'approved' : 'awaiting_second_approval');
      const cases = (await owner.query<{ key: string; status: string }>(`select dedupe_key as key, status::text from ops.case where kind = 'payout_outcome_unknown' and payload->>'transferId' = $1 order by dedupe_key`, [t.id])).rows;
      const differs = handWon && [...l.heard].some((h) => (h === 'settled') !== (state === 'settled'));
      expect(cases).toEqual([
        { key: `payout_outcome_unknown:${t.id}`, status: handWon ? 'resolved' : 'open' },
        ...(differs ? [{ key: `payout_outcome_unknown:${t.id}:bank_${state === 'settled' ? 'failed' : 'settled'}`, status: 'open' }] : []),
      ]);
    };
    return { ...l, approve, expectHandEnd };
  }
  /** Whoever is refused is refused for the payout's state: a deadlock, a lock timeout or an overdraft is no answer. */
  const expectTold = (all: readonly PromiseSettledResult<unknown>[]): void => {
    for (const r of all) if (r.status === 'rejected') expect(r).toMatchObject({ reason: { code: 'IDEMPOTENCY_CONFLICT' } });
  };

  type Pair = [who: Who, setup: Setup, first: Msg, second: Msg];
  const PAIRS: readonly Pair[] = [
    ['member', 'cooling', 'run', 'cancel'], ['member', 'cooling', 'cancel', 'run'],
    ['member', 'reserved', 'send', 'cancel'], ['member', 'reserved', 'cancel', 'send'], ['member', 'reserved', 'cancel', 'cancel'],
    ...(['member', 'institution'] as const).flatMap((who): Pair[] => [
      [who, 'cooling', 'run', 'run'], [who, 'reserved', 'send', 'send'],
      [who, 'waiting', 'expire', 'expire'], [who, 'waiting', 'expire', 'reject'], [who, 'waiting', 'reject', 'expire'],
      [who, 'sent', 'settled', 'failed'], [who, 'sent', 'failed', 'settled'], [who, 'sent', 'failed', 'failed'], [who, 'sent', 'settled', 'settled'],
      [who, 'straight', 'settled', 'failed'], [who, 'straight', 'failed', 'settled'],
    ]),
  ];

  it.each(PAIRS)('%s, %s: a %s holding the payout\'s row makes the %s wait, and the payout ends once', async (who, setup, first, second) => {
    let waits = 0;
    for (let nth = 1; ; nth += 1) {
      const l = await start(who, setup);
      const names = roundNames('t1997', 'first', 'second');
      const p = park(nth);
      const one = l.act(first, side(appDb, names.first, p.after));
      one.catch(() => undefined);
      let two: Promise<unknown> = Promise.resolve();
      try {
        await Promise.race([p.entered, one.catch(() => undefined)]);
        if (!p.held()) break;
        let done = false;
        two = l.act(second, side(appDb, names.second)).finally(() => (done = true));
        two.catch(() => undefined);
        // The second may have nothing to wait for: it reads that an ending began and has nothing to lock before it is told.
        const wait = waitForLockWait(owner, { like: '%', waiter: names.second, holder: names.first }).then(() => (waits += 1), (e: unknown) => { if (!done) throw e; });
        await Promise.race([wait, two.catch(() => undefined)]);
      } finally {
        p.release();
        await Promise.allSettled([one, two]);
      }
      expectTold(await Promise.allSettled([one, two]));
      await l.expectEnd();
    }
    expect(waits).toBeGreaterThan(0);
  });

  it.each(['member', 'institution'] as const)('%s: many messages at once, none of them parked, end each payout once', async (who) => {
    const STORMS: readonly [Setup, readonly Msg[]][] = [
      ['cooling', who === 'member' ? ['run', 'cancel', 'run', 'cancel'] : ['run', 'run', 'run']],
      ['reserved', who === 'member' ? ['send', 'cancel', 'send', 'cancel'] : ['send', 'send', 'send']],
      ['waiting', ['expire', 'reject', 'expire']],
      ['waiting', ['approve', 'expire', 'expire']],
      ['sent', ['settled', 'failed', 'failed', 'settled']],
      ['straight', ['failed', 'settled', 'send', 'failed']],
    ];
    for (let i = 0; i < 3; i += 1) {
      for (const [setup, msgs] of STORMS) {
        const l = await start(who, setup);
        expectTold(await Promise.allSettled(msgs.map((m) => l.act(m, side(appDb, `t1997-storm-${m}`)))));
        await l.expectEnd();
      }
    }
  });

  type Against = [who: Who, setup: 'straight' | 'sent', outcome: Outcome, answer: 'settled' | 'failed'];
  const AGAINST: readonly Against[] = (['member', 'institution'] as const).flatMap((who): Against[] => [
    [who, 'sent', 'paid', 'failed'], [who, 'sent', 'not_paid', 'settled'], [who, 'sent', 'paid', 'settled'], [who, 'sent', 'not_paid', 'failed'],
    [who, 'straight', 'paid', 'failed'], [who, 'straight', 'not_paid', 'settled'],
  ]);

  it.each(AGAINST.flatMap(([who, setup, outcome, answer]) => (['the approval', 'the answer'] as const).map((first) => [who, setup, outcome, answer, first] as const)))(
    'T-2163 %s, %s: finance ending it %s and the bank saying %s, %s holding the payout\'s row first: one end, one journal',
    async (who, setup, outcome, answer, first) => {
      let waits = 0;
      for (let nth = 1; ; nth += 1) {
        const l = await proposed(who, setup, outcome);
        const names = roundNames('t2163', 'first', 'second');
        const p = park(nth);
        const run = (side_: 'the approval' | 'the answer', db: Database) => (side_ === 'the approval' ? l.approve(db) : l.act(answer, db));
        const one = run(first, side(appDb, names.first, p.after));
        one.catch(() => undefined);
        let two: Promise<unknown> = Promise.resolve();
        try {
          await Promise.race([p.entered, one.catch(() => undefined)]);
          if (!p.held()) break;
          let done = false;
          two = run(first === 'the approval' ? 'the answer' : 'the approval', side(appDb, names.second)).finally(() => (done = true));
          two.catch(() => undefined);
          const wait = waitForLockWait(owner, { like: '%', waiter: names.second, holder: names.first }).then(() => (waits += 1), (e: unknown) => { if (!done) throw e; });
          await Promise.race([wait, two.catch(() => undefined)]);
        } finally {
          p.release();
          await Promise.allSettled([one, two]);
        }
        const [a, b] = await Promise.allSettled([one, two]);
        expectTold([a!, b!]);
        // Whoever locked the payout's row first ended it.
        expect((first === 'the approval' ? a! : b!).status).toBe(first === 'the approval' ? 'fulfilled' : 'rejected');
        await l.expectHandEnd(first === 'the approval');
      }
      expect(waits).toBeGreaterThan(0);
    },
  );

  it.each((['member', 'institution'] as const).flatMap((who) => (['paid', 'not_paid'] as const).map((outcome) => [who, outcome] as const)))(
    'T-2163 %s, %s: two approvals at once end it once',
    async (who, outcome) => {
      let waits = 0;
      for (let nth = 1; ; nth += 1) {
        const l = await proposed(who, 'sent', outcome);
        const names = roundNames('t2163', 'first', 'second');
        const p = park(nth);
        const one = l.approve(side(appDb, names.first, p.after));
        one.catch(() => undefined);
        let two: Promise<unknown> = Promise.resolve();
        try {
          await Promise.race([p.entered, one.catch(() => undefined)]);
          if (!p.held()) break;
          let done = false;
          two = l.approve(side(appDb, names.second)).finally(() => (done = true));
          two.catch(() => undefined);
          const wait = waitForLockWait(owner, { like: '%', waiter: names.second, holder: names.first }).then(() => (waits += 1), (e: unknown) => { if (!done) throw e; });
          await Promise.race([wait, two.catch(() => undefined)]);
        } finally {
          p.release();
          await Promise.allSettled([one, two]);
        }
        const all = await Promise.allSettled([one, two]);
        expectTold(all);
        expect(all[0]!.status).toBe('fulfilled');
        await l.expectHandEnd(true);
      }
      expect(waits).toBeGreaterThan(0);
    },
  );

  it.each(['the repeat', 'the sweep'] as const)('T-2231 institution, KYB closed before the approval: a refused repeat and the sweep at once, %s holding the payout\'s row first: one end and no send', async (first) => {
    /** Past the five minutes the sweep leaves a running request alone, inside the day a payout goes on. */
    const at = new Date(T0.getTime() + 6 * 60_000);
    let waits = 0;
    for (let nth = 1; ; nth += 1) {
      const l = await start('institution', 'begun');
      await decideKyb(owner, l.party, 'rejected');
      const names = roundNames('t2231', 'first', 'second');
      const p = park(nth);
      const go = (side_: 'the repeat' | 'the sweep', db: Database): Promise<unknown> => (side_ === 'the repeat' ? l.repeat(db, at) : l.sweep(db, at));
      const one = go(first, side(appDb, names.first, p.after));
      one.catch(() => undefined);
      let two: Promise<unknown> = Promise.resolve();
      try {
        await Promise.race([p.entered, one.catch(() => undefined)]);
        if (!p.held()) break;
        let done = false;
        two = go(first === 'the repeat' ? 'the sweep' : 'the repeat', side(appDb, names.second)).finally(() => (done = true));
        two.catch(() => undefined);
        const wait = waitForLockWait(owner, { like: '%', waiter: names.second, holder: names.first }).then(() => (waits += 1), (e: unknown) => { if (!done) throw e; });
        await Promise.race([wait, two.catch(() => undefined)]);
      } finally {
        p.release();
        await Promise.allSettled([one, two]);
      }
      const [a, b] = await Promise.allSettled([one, two]);
      const [repeated, swept] = first === 'the repeat' ? [a!, b!] : [b!, a!];
      expect(repeated).toMatchObject({ status: 'rejected', reason: { code: 'FEATURE_OFF' } });
      expect(swept).toMatchObject({ status: 'fulfilled' });
      // KYB opens again: the ended payout is answered as it ended, and nothing is sent for it.
      await decideKyb(owner, l.party);
      expect(await l.repeat(owner, at)).toMatchObject({ state: 'failed' });
      const t = await l.row();
      expect([t.state, t.failureCode, l.asked()]).toEqual(['failed', 'PAYOUT_FAILED', 0]);
      const counted = (await owner.query<{ ends: number; journals: number; requests: number }>(
        `select (select count(*)::int from ops.transfer_event where transfer_id = $1 and to_state in ('settled', 'failed', 'cancelled')) as ends,
                (select count(*)::int from ledger.journal where transfer_id = $1) as journals,
                (select count(*)::int from ops.approval_request where kind = 'payout' and subject = $1::text) as requests`,
        [t.id],
      )).rows[0]!;
      expect(counted).toEqual({ ends: 1, journals: 0, requests: 0 });
      expect(await balances(l.party)).toEqual({ institution_master: FUNDS });
    }
    expect(waits).toBeGreaterThan(0);
  });

  it('two payouts of one purse, one reserving while the other gives its reserve back, do not block each other for good', async () => {
    for (let i = 0; i < 6; i += 1) {
      const party = await fund('member');
      const a = await start('member', 'reserved', { party, amount: 300_000n });
      const b = await start('member', 'cooling', { party, amount: 300_000n });
      const c = await start('member', 'reserved', { party, amount: 300_000n });
      const all = await Promise.allSettled([a.act('cancel', side(appDb, 't1997-a')), b.act('run', side(appDb, 't1997-b')), c.act('send', side(appDb, 't1997-c')), b.act('run', side(appDb, 't1997-d'))]);
      for (const r of all) expect(r).toMatchObject({ status: 'fulfilled' });
      expect(await a.expectEnd(false)).toBe('cancelled');
      expect(await b.expectEnd(false)).toBe('settled');
      expect(await c.expectEnd(false)).toBe('settled');
      expect(await balances(party)).toEqual({ wallet: FUNDS - 600_000n });
    }
  });

  it('a failure returning the money and the closure of the same member\'s account, at once, both answer', async () => {
    for (let i = 0; i < 6; i += 1) {
      const party = await fund('member', 200_000n);
      const l = await start('member', 'straight', { party, amount: 200_000n });
      const all = await Promise.allSettled([appOn(side(appDb, 't1997-closure')).services.closure.close(party, DUE), l.act('failed', side(appDb, 't1997-failed'))]);
      for (const r of all) expect(r).toMatchObject({ status: 'fulfilled' });
      expect(await l.expectEnd(false)).toBe('failed');
      expect(await balances(party)).toEqual({ wallet: 200_000n });
    }
  });
});
