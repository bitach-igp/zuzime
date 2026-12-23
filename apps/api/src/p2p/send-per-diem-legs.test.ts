// TST-PAY-012, TST-PAY-005 (T-1320): the ledger send path never acts on a per-diem move leg (T-1163). A leg is a `p2p` transfer with ONE
// party (`{id}:out` the sender, `{id}:in` and `{id}:undo` the recipient or the sender), so the send sweep, POST /transfers, the release-holds
// job, an agent intent and the hold cancel must all leave it alone: never `failed`, never settled through the ledger, never an ownerless
// ledger.account. Legs are made by the real move workflow over the MemberAccountSimulator and PGlite. Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { BillingSimulator, KycSimulator, MemberAccountSimulator, NotifySimulator, fixedClock } from '@zuz/ports';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { ApprovalService } from '../approvals/service.ts';
import { AuditService } from '../audit/service.ts';
import { DEFAULT_FX_MARKUP_BPS, PlanService } from '../billing/plans.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { RateService } from '../fx/rates.ts';
import { KycService } from '../kyc/service.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { PreferenceService } from '../me/preferences.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService, type Transfer } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from '../wallet/member-accounts.ts';
import { legKey, runPerDiemMove, type PerDiemMoveDeps } from '../wallet/per-diem-move.ts';
import { NoticeGate } from '../notify/gate.ts';
import { P2pHoldService } from './holds.ts';
import { P2pLimitService } from './limits.ts';
import { P2pSendService, isLedgerSend, runSend, settleKey } from './send.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
const LATER = new Date(NOW.getTime() + 2 * 60_000);
const PROVIDER = 'crowded';
const usd = (minor: bigint) => money(minor, 'USD');

let db: TestDatabase;
let accounts: AccountService;
let ledger: PostgresLedger;
let transfers: TransferService;
let holds: P2pHoldService;
let send: P2pSendService;
const identity = new InMemoryIdentityRepository();
const sim = new MemberAccountSimulator();
let n = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  ledger = new PostgresLedger(db);
  accounts = new AccountService(db, ledger);
  transfers = new TransferService(db);
  holds = new P2pHoldService(db, ledger, accounts, transfers);
  const plans = new PlanService(db);
  send = new P2pSendService({
    db,
    ledger,
    accounts,
    transfers,
    limits: new P2pLimitService(db, new MembershipService(db, plans, new BillingSimulator()), new EntitlementService(db, plans), plans),
    holds,
    kyc: new KycService(db, new KycSimulator(fixedClock(NOW.toISOString())), 'IL'),
    identity,
    noticeGate: new NoticeGate({ db, identity, port: new NotifySimulator(), optOuts: { isOptedOut: async () => false }, clock: () => NOW }),
    preferences: new PreferenceService(db),
    rates: new RateService(db, new ApprovalService(db), new AuditService(db)),
    markups: { markupFor: async () => DEFAULT_FX_MARKUP_BPS },
  });
}, 60_000);
afterAll(async () => db.close());

interface World {
  wf: string;
  sender: string;
  recipient: string;
  senderParty: string;
  recipientParty: string;
  senderAccount: string;
  recipientAccount: string;
  home: string;
  deps: PerDiemMoveDeps;
}

/** A fresh institution with two per-diem students and a home account; the sender holds $100.00 at the bank. */
async function world(): Promise<World> {
  const k = ++n;
  const home = `h:t1320-${k}`;
  const inst = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  const mk = async (i: number) => {
    const id = uuidv7(NOW);
    const party = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, party]);
    const opened = await sim.openAccount(
      {
        subjectId: id,
        homeRef: home,
        owner: {
          firstName: 'Test',
          lastName: 'Owner',
          email: 'owner@example.test',
          mobile: `+1415557${String(1000 + k * 10 + i)}`,
        },
      },
      `open-${id}`,
    );
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, {
      entityType: PERDIEM_ACCOUNT_REF,
      entityId: id,
      provider: PROVIDER,
      externalId: opened.accountRef,
    });
    return { id, party, account: opened.accountRef };
  };
  const s = await mk(1);
  const r = await mk(2);
  sim.credit(s.account, usd(10_000n));
  const deps: PerDiemMoveDeps = {
    db,
    flags: new StaticFlags(undefined, {
      'p2p.enabled': true,
      'wallet.perDiem': true,
    }),
    transfers,
    port: sim,
    provider: PROVIDER,
    homeOf: async () => home,
  };
  return {
    wf: `wf-t1320-${k}-${uuidv7(NOW)}`,
    sender: s.id,
    recipient: r.id,
    senderParty: s.party,
    recipientParty: r.party,
    senderAccount: s.account,
    recipientAccount: r.account,
    home,
    deps,
  };
}
const move = (w: World, now = NOW) =>
  runPerDiemMove(
    w.deps,
    {
      workflowId: w.wf,
      senderEnrolmentId: w.sender,
      recipientEnrolmentId: w.recipient,
      amount: usd(2_500n),
    },
    now,
  );
const leg = async (w: World, name: 'out' | 'in' | 'undo'): Promise<Transfer> => (await transfers.byKey(legKey(w.wf, name)))!;

async function member(phone: string): Promise<string> {
  const partyId = uuidv7(NOW);
  await identity.createUser({
    partyId,
    phone,
    status: 'active',
    roles: ['member'],
    createdAt: NOW.toISOString(),
  });
  return partyId;
}
const credit = async (partyId: string, minor: bigint, currency: 'ILS' | 'USD') => {
  const wallet = await accounts.memberAccount(partyId, 'wallet', currency);
  const partner = await accounts.systemAccount('partner_settlement', currency);
  await ledger.post({
    idempotencyKey: `credit-${partyId}-${currency}-${minor}`,
    kind: 'load',
    postings: [
      { accountId: partner, currency, amountMinor: minor },
      { accountId: wallet, currency, amountMinor: -minor },
    ],
  });
};
const available = async (partyId: string, currency: 'ILS' | 'USD') => (await accounts.purses(partyId)).find((p) => p.currency === currency)!.available.minor;
const ownerless = async () => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.account where owner_party_id is null`)).rows[0]!.n;
const events = async (id: string) => (await db.query<{ to_state: string }>(`select to_state from ops.transfer_event where transfer_id = $1 order by id`, [id])).rows.map((r) => r.to_state);
const journalsOf = async (id: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ledger.journal where transfer_id = $1`, [id])).rows[0]!.n;
const contextRows = async (id: string) =>
  (
    await db.query<{ n: number }>(`select (select count(*) from ops.transfer_recipient_context where transfer_id = $1) + (select count(*) from ops.transfer_send_wizard where transfer_id = $1) as n`, [
      id,
    ])
  ).rows[0]!.n;
const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a DomainError');
};
/** What SendWorkflow.sweep() does (apps/worker cannot be imported here; its own test covers the class). */
async function sweep(now: Date): Promise<{ attempted: number; errors: string[] }> {
  const out = { attempted: 0, errors: [] as string[] };
  for (const t of await send.stale(now, 60_000, 100)) {
    out.attempted += 1;
    try {
      await runSend(
        send,
        {
          fromPartyId: t.fromPartyId!,
          toPartyId: t.toPartyId!,
          amount: t.amount,
          ...(t.note ? { note: t.note } : {}),
        },
        t.idempotencyKey,
        now,
      );
    } catch (e) {
      out.errors.push((e as Error).message);
    }
  }
  return out;
}
/** A real two-party ledger send, submitted at `at`, left for the sweep. */
async function ledgerSend(note?: string, at = NOW): Promise<{ t: Transfer; a: string; b: string }> {
  const a = await member(`+97250${String(7_000_000 + ++n)}`);
  const b = await member(`+97250${String(7_000_000 + ++n)}`);
  await credit(a, 20_000n, 'ILS');
  const t = await send.begin(
    {
      fromPartyId: a,
      toPartyId: b,
      amount: money(5_000n, 'ILS'),
      ...(note ? { note } : {}),
    },
    `ls-${a}`,
    at,
  );
  return { t: await send.submit(t, at), a, b };
}

describe('isLedgerSend', () => {
  it('decides by the parties, never by the note', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await move(w);
    const out = await leg(w, 'out');
    expect(out.note).toMatch(/^pdm1:/);
    expect(isLedgerSend(out)).toBe(false);
    const { t } = await ledgerSend('pdm1:fake:note');
    expect(t.note).toBe('pdm1:fake:note');
    expect(isLedgerSend(t)).toBe(true);
    expect(isLedgerSend({ ...t, kind: 'load' })).toBe(false);
  });
});

describe('stale() (the send sweep)', () => {
  it('never returns an out or in leg, still returns a ledger send, and 100 older in legs do not crowd it out of the limit', async () => {
    const before = await ownerless();
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await move(w);
    expect((await leg(w, 'out')).state).toBe('submitted');
    const w2 = await world();
    sim.pendingPayment(legKey(w2.wf, 'in'));
    await move(w2);
    expect((await leg(w2, 'in')).state).toBe('submitted');
    const older = new Date(NOW.getTime() - 60 * 60_000);
    // The 100 older in legs in two statements (the service would take about 200 round trips): the same columns create then apply('submit') set.
    const tag = `t1320-crowd-${n}-${uuidv7(NOW)}`;
    await db.query(
      `insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, note, created_at, updated_at, market)
       select gen_random_uuid(), $1 || '-' || g, 'p2p', null, gen_random_uuid(), 100, 'USD', 'submitted', 'pdm1:a:b:h=0000000000000000', $2, $2, $3 from generate_series(1, 100) g`,
      [tag, older, transfers.market],
    );
    await db.query(
      `insert into ops.transfer_event (transfer_id, from_state, to_state, at)
       select t.id, s.from_state, s.to_state, $2 from ops.transfer t cross join (values (null::text, 'created'), ('created', 'submitted')) as s(from_state, to_state) where t.idempotency_key like $1 || '-%'`,
      [tag, older],
    );
    // One seeded row against one the service made: the same in every column but id, key, the party and the times, with the same events.
    const shape = async (key: string) =>
      (
        await db.query<{ t: unknown; e: unknown }>(
          `select to_jsonb(t) - 'id' - 'idempotency_key' - 'to_party_id' - 'created_at' - 'updated_at' as t,
                  (select jsonb_agg(jsonb_build_array(e.from_state, e.to_state, e.reason) order by e.id) from ops.transfer_event e where e.transfer_id = t.id) as e
             from ops.transfer t where t.idempotency_key = $1`,
          [key],
        )
      ).rows[0];
    const made = await transfers.create({ idempotencyKey: `${tag}-made`, kind: 'p2p', toPartyId: uuidv7(NOW), amount: usd(100n), note: 'pdm1:a:b:h=0000000000000000' }, older);
    expect((await transfers.apply(made.id, 'submit', older)).state).toBe('submitted');
    expect(await shape(`${tag}-1`)).toEqual(await shape(`${tag}-made`));
    const ls = await ledgerSend();
    const ids = (await send.stale(LATER, 60_000, 100)).map((t) => t.id);
    expect(ids).toContain(ls.t.id);
    expect(ids).not.toContain((await leg(w, 'out')).id);
    expect(ids).not.toContain((await leg(w2, 'in')).id);
    for (const t of await send.stale(LATER, 60_000, 500)) expect(isLedgerSend(t)).toBe(true);
    expect(await ownerless()).toBe(before);
    // 30 s: PGlite runs on the test worker's thread, so under a parallel `pnpm test` its queries get a fraction of a core (T-1535).
  }, 30_000);
});

describe('POST /transfers and begin() under a leg key', () => {
  it('refuses with IDEMPOTENCY_CONFLICT and changes nothing: no event, no journal, no context, no ownerless account', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await move(w);
    await credit(w.senderParty, 10_000n, 'USD');
    const out = await leg(w, 'out');
    const before = {
      ownerless: await ownerless(),
      events: await events(out.id),
      bal: await available(w.senderParty, 'USD'),
    };
    const body = {
      toPartyId: w.recipientParty,
      amount: { minor: '2500', currency: 'USD' },
      recipientContext: { category: 'other', israelConnection: 'family' },
    };
    const e = await code(send.send(w.senderParty, body, legKey(w.wf, 'out'), LATER));
    expect(e).toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
      message: 'This Idempotency-Key already names another operation',
    });
    const e2 = await code(
      runSend(
        send,
        {
          fromPartyId: w.senderParty,
          toPartyId: w.recipientParty,
          amount: usd(2_500n),
          recipientContext: { category: 'other', israelConnection: 'family' },
        },
        legKey(w.wf, 'out'),
        LATER,
      ),
    );
    expect(e2.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await leg(w, 'out')).toEqual(out);
    expect(await events(out.id)).toEqual(before.events);
    expect(await journalsOf(out.id)).toBe(0);
    expect(await contextRows(out.id)).toBe(0);
    expect(await available(w.senderParty, 'USD')).toBe(before.bal);
    expect(await ownerless()).toBe(before.ownerless);
  });

  it('the release-holds job and an agent intent (the same send call under the leg key) are refused through begin()', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await move(w);
    const out = await leg(w, 'out');
    const before = {
      ownerless: await ownerless(),
      events: await events(out.id),
    };
    // The job reads a held p2p row and runs `runSend` with its parties as stored: one of them is undefined for a leg.
    const asJob = {
      fromPartyId: out.fromPartyId!,
      toPartyId: out.toPartyId!,
      amount: out.amount,
      ...(out.note ? { note: out.note } : {}),
    };
    expect((await code(runSend(send, asJob, out.idempotencyKey, LATER))).code).toBe('IDEMPOTENCY_CONFLICT');
    // IntentService.execute calls `p2p.send(partyId, payload, key)`.
    expect(
      (
        await code(
          send.send(
            w.senderParty,
            {
              toPartyId: w.recipientParty,
              amount: { minor: '2500', currency: 'USD' },
            },
            out.idempotencyKey,
            LATER,
          ),
        )
      ).code,
    ).toBe('IDEMPOTENCY_CONFLICT');
    expect(await events(out.id)).toEqual(before.events);
    expect(await journalsOf(out.id)).toBe(0);
    expect(await ownerless()).toBe(before.ownerless);
  });

  it('a leg held by staff with no holdReleasesAt is never returned by expiredHolds', async () => {
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await move(w);
    const out = await leg(w, 'out');
    await transfers.apply(out.id, 'hold', NOW, { reason: 'staff' });
    expect((await transfers.expiredHolds(new Date('2030-01-01T00:00:00Z'))).map((t) => t.id)).not.toContain(out.id);
  });
});

describe('the sweep never fails an in or undo leg', () => {
  it('an in leg waiting at the bank stays submitted with no fail event, and a replay makes one move for in and none for undo', async () => {
    const before = await ownerless();
    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'in'));
    expect(await move(w)).toMatchObject({ status: 'pending', waitingOn: 'in' });
    const inLeg = await leg(w, 'in');
    expect((await sweep(LATER)).errors).toEqual([]);
    expect(
      (
        await code(
          runSend(
            send,
            {
              fromPartyId: inLeg.fromPartyId!,
              toPartyId: inLeg.toPartyId!,
              amount: inLeg.amount,
            },
            inLeg.idempotencyKey,
            LATER,
          ),
        )
      ).code,
    ).toBe('IDEMPOTENCY_CONFLICT');
    expect((await leg(w, 'in')).state).toBe('submitted');
    expect(await events(inLeg.id)).toEqual(['created', 'submitted']);
    expect(await ownerless()).toBe(before);
    const moves: string[] = [];
    const spy = sim.move.bind(sim);
    sim.move = async (i, k) => (moves.push(k), spy(i, k));
    try {
      expect((await move(w, LATER)).status).toBe('settled');
    } finally {
      sim.move = spy;
    }
    expect(moves.filter((k) => k === legKey(w.wf, 'in'))).toHaveLength(0); // the stored payment is read back, never paid twice
    expect(await transfers.byKey(legKey(w.wf, 'undo'))).toBeUndefined();
    expect((await leg(w, 'in')).state).toBe('settled');
    expect(await journalsOf(inLeg.id)).toBe(0);
  });

  it('an undo leg waiting at the bank is left as it is', async () => {
    const before = await ownerless();
    const w = await world();
    sim.setStatus(w.recipientAccount, 'frozen');
    sim.pendingPayment(legKey(w.wf, 'undo'));
    expect(await move(w)).toMatchObject({
      status: 'pending',
      waitingOn: 'undo',
    });
    const undo = await leg(w, 'undo');
    expect(undo.state).toBe('submitted');
    expect((await sweep(LATER)).errors).toEqual([]);
    expect(
      (
        await code(
          send.send(
            w.senderParty,
            {
              toPartyId: w.recipientParty,
              amount: { minor: '2500', currency: 'USD' },
            },
            undo.idempotencyKey,
            LATER,
          ),
        )
      ).code,
    ).toBe('IDEMPOTENCY_CONFLICT');
    expect((await leg(w, 'undo')).state).toBe('submitted');
    expect(await events(undo.id)).toEqual(['created', 'submitted']);
    expect(await ownerless()).toBe(before);
    expect((await move(w, LATER)).status).toBe('failed'); // compensated: the sender is whole
    expect((await leg(w, 'undo')).state).toBe('settled');
    expect(await events((await leg(w, 'in')).id)).toEqual(['created', 'submitted', 'failed']); // the bank's own rejection, recorded once by the move
  });
});

describe('the ledger path never settles an out leg', () => {
  it('with USD 100.00 in the sender Zuz wallet, the sweep and send() leave the out leg submitted, with no journal and no hold', async () => {
    const before = await ownerless();
    const w = await world();
    await credit(w.senderParty, 10_000n, 'USD');
    sim.pendingPayment(legKey(w.wf, 'out'));
    expect(await move(w)).toMatchObject({
      status: 'pending',
      waitingOn: 'out',
    });
    const out = await leg(w, 'out');
    expect(await available(w.senderParty, 'USD')).toBe(10_000n);
    for (let i = 0; i < 2; i += 1) {
      expect((await sweep(LATER)).errors).toEqual([]);
      await code(
        send.send(
          w.senderParty,
          {
            toPartyId: w.recipientParty,
            amount: { minor: '2500', currency: 'USD' },
          },
          out.idempotencyKey,
          LATER,
        ),
      );
    }
    expect((await leg(w, 'out')).state).toBe('submitted');
    expect(await journalsOf(out.id)).toBe(0);
    expect(await events(out.id)).toEqual(['created', 'submitted']);
    expect(await available(w.senderParty, 'USD')).toBe(10_000n);
    expect((await db.query(`select 1 from ledger.journal where idempotency_key like $1`, [`${out.idempotencyKey}%`])).rows).toHaveLength(0);
    expect(await ownerless()).toBe(before);
  });
});

describe('a ledger send is unaffected', () => {
  it('a two-party send whose note starts pdm1: is swept and settled as today', async () => {
    const before = await ownerless();
    const { t, a, b } = await ledgerSend('pdm1:not:a-leg');
    expect((await sweep(LATER)).errors).toEqual([]);
    expect((await transfers.get(t.id))!.state).toBe('settled');
    expect(await journalsOf(t.id)).toBe(1);
    expect((await db.query(`select 1 from ledger.journal where idempotency_key = $1`, [settleKey(t.idempotencyKey)])).rows).toHaveLength(1);
    expect(await available(a, 'ILS')).toBe(15_000n);
    expect(await available(b, 'ILS')).toBe(5_000n);
    expect(await ownerless()).toBe(before);
  });

  it('a held ledger send is cancelled as today; a held out leg is 404 and stays pending_hold', async () => {
    const a = await member(`+97250${String(7_000_000 + ++n)}`);
    const b = await member(`+97250${String(7_000_000 + ++n)}`);
    await credit(a, 100_000n, 'ILS');
    const r = await runSend(send, { fromPartyId: a, toPartyId: b, amount: money(60_000n, 'ILS') }, `held-${a}`, NOW);
    expect(r.transfer.state).toBe('pending_hold');
    expect((await holds.cancel(r.transfer.id, a, NOW)).state).toBe('cancelled');

    const w = await world();
    sim.pendingPayment(legKey(w.wf, 'out'));
    await move(w);
    const out = await leg(w, 'out');
    await transfers.apply(out.id, 'hold', NOW, { reason: 'staff' });
    const e = await code(holds.cancel(out.id, w.senderParty, NOW));
    expect(e).toMatchObject({
      code: 'NOT_FOUND',
      message: 'Transfer not found',
    });
    expect((await leg(w, 'out')).state).toBe('pending_hold');
    expect(await events(out.id)).toEqual(['created', 'submitted', 'pending_hold']);
  });
});
