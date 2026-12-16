// T-1448 (TST-LED-003, REQ-LED-003): a member-to-member move end to end through the link. Between ZuZ members a send is a book move through the
// institution's home account (`runPerDiemMove`, T-1163): TWO legs, `{id}:out` (the sender's per-diem to the home) and `{id}:in` (the home to the
// recipient's per-diem), each an ops.transfer whose bank payment ref `PerDiemLeg` stores under `perdiem_payment`. This card changes no link code: it
// pins what `linkEntry` does with such a move. K3 the per-diem side over the member-account simulator, K3b the home side through a TEST-LOCAL scoped
// source, K4 an originated ACH is never linked as a book leg, K5 today's gap: the real `homeSource` over the Crowded fake links no home row.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CrowdedClient, CrowdedInstitutionBankingAdapter, CrowdedPerDiemAccounts, FakeCrowded } from '@zuz/adapters';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountSimulator } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { US_FUNDING_REF_TYPE } from '../institutions/us-funding.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from '../wallet/member-accounts.ts';
import { PAYMENT_REF } from '../wallet/per-diem-leg.ts';
import { runPerDiemMove, type PerDiemMoveDeps } from '../wallet/per-diem-move.ts';
import { ensureAccount, perDiemSource, ProjectionService, type ProjectionSource } from './projection.ts';
import { homeSource } from './projection-home.ts';

const PROVIDER = 'sim';
/** Crowded's wire amount is integer cents as a JSON number. */
const FIVE_DOLLARS: number = 500;
const usd = (n: bigint) => money(n, 'USD');
const day = (d: number) => new Date(Date.UTC(2026, 11, d));
const FLAGS = new StaticFlags(undefined, { 'ledger.projection': true, 'wallet.perDiem': true, 'p2p.enabled': true });
const WINDOW = { from: day(1), to: day(3), now: day(3) };

let db: TestDatabase;
let n = 0;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

/** An institution with two active enrolments (A the sender, B the recipient), each with a party and a per-diem account ref bound to `provider`. */
async function enrolments(provider: string, open: (subjectId: string, k: number) => Promise<string>) {
  const k = ++n;
  const inst = uuidv7(day(1));
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  const mk = async (i: number) => {
    const id = uuidv7(day(1));
    const party = uuidv7(day(1));
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, party]);
    const account = await open(id, k * 10 + i);
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider, externalId: account });
    return { id, party, account };
  };
  return { k, inst, a: await mk(1), b: await mk(2) };
}

const count = async (sql: string, p: unknown[] = []) => BigInt((await db.query<{ n: string }>(sql, p)).rows[0]!.n);
const links = (accountId: string) =>
  db.query<{ direction: string; transfer_id: string; e_amount: string; t_amount: string }>(
    `select e.direction::text as direction, l.transfer_id, e.amount_minor as e_amount, t.amount_minor as t_amount
     from ledger.projection_link l join ledger.projection_entry e on e.id = l.entry_id join ops.transfer t on t.id = l.transfer_id where e.account_id = $1`,
    [accountId],
  );
const entries = (accountId: string) => count('select count(*) as n from ledger.projection_entry where account_id = $1', [accountId]);

/** A member-to-member move over the member-account simulator: A holds $100.00, B nothing, the home is a fresh simulator home. */
async function simWorld() {
  const sim = new MemberAccountSimulator(fixedClock('2026-12-01T00:00:00Z'));
  const home = `h:p2p${n + 1}`;
  const w = await enrolments(PROVIDER, async (subjectId, k) => {
    const o = await sim.openAccount({ subjectId, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415558${String(1000 + k)}` } }, `open-${subjectId}`);
    if (!('accountRef' in o)) throw new Error('no account');
    return o.accountRef;
  });
  sim.credit(w.a.account, usd(10_000n));
  const deps: PerDiemMoveDeps = { db, flags: FLAGS, transfers: new TransferService(db), port: sim, provider: PROVIDER, homeOf: async () => home };
  // The TEST-LOCAL scoped home source: the simulator's own home rows, which carry the payment ref. Production has no such source (K5).
  const scopedHome: ProjectionSource = {
    kind: 'home',
    provider: PROVIDER,
    async *rows(_ref, from, to) {
      for (const r of sim.homeRows(home)) if (Date.parse(r.postedAt) >= from.getTime() && Date.parse(r.postedAt) < to.getTime()) yield { transactionRef: r.transactionRef, ...(r.paymentRef !== undefined ? { paymentRef: r.paymentRef } : {}), kind: r.kind, amount: r.amount, postedAt: new Date(r.postedAt) };
    },
    figures: async () => ({ balance: sim.homeBalance(home) }),
  };
  const svc = new ProjectionService({ db, flags: FLAGS, sources: { per_diem: perDiemSource(sim, PROVIDER), home: scopedHome } });
  const acct = (subjectId: string, accountRef: string) => ensureAccount(db, { kind: 'per_diem', subjectId, accountRef, provider: PROVIDER, currency: 'USD', market: 'US', now: day(1) });
  const accounts = { a: await acct(w.a.id, w.a.account), b: await acct(w.b.id, w.b.account), home: await ensureAccount(db, { kind: 'home', subjectId: w.inst, accountRef: home, provider: PROVIDER, currency: 'USD', market: 'US', now: day(1) }) };
  const move = async (cents: bigint) => {
    const out = await runPerDiemMove(deps, { workflowId: `p2p-${w.k}-${uuidv7(day(1))}`, senderEnrolmentId: w.a.id, recipientEnrolmentId: w.b.id, amount: usd(cents) }, day(1));
    return out;
  };
  return { ...w, sim, accounts, move, ingest: async (...ids: string[]) => { for (const id of ids) await svc.ingestWindow({ accountId: id, ...WINDOW }); } };
}

describe('a member-to-member move through the link (T-1448)', () => {
  // TST-LED-003
  it('K3 per-diem side: the sender\'s debit and the recipient\'s credit each link to the transfer of their own leg, once, and a re-list adds no link', async () => {
    const w = await simWorld();
    const transfersBefore = await count(`select count(*) as n from ops.transfer`);
    const out = await w.move(2_500n);
    expect(out.status).toBe('settled');
    // The move made exactly its two legs and the test made nothing else.
    expect(await count(`select count(*) as n from ops.transfer`)).toBe(transfersBefore + 2n);
    expect(out.transfers.in).toBeDefined();
    await w.ingest(w.accounts.a, w.accounts.b);
    await w.ingest(w.accounts.a, w.accounts.b);
    const [a, b] = [await links(w.accounts.a), await links(w.accounts.b)];
    // A's account lists the vendor-posted funding credit (no payment ref, no link) and the debit of the `out` leg.
    expect(await entries(w.accounts.a)).toBe(2n);
    expect(a.rows).toHaveLength(1);
    expect(a.rows[0]).toMatchObject({ direction: 'debit', transfer_id: out.transfers.out });
    expect(await entries(w.accounts.b)).toBe(1n);
    expect(b.rows).toHaveLength(1);
    expect(b.rows[0]).toMatchObject({ direction: 'credit', transfer_id: out.transfers.in });
    for (const r of [...a.rows, ...b.rows]) expect(BigInt(r.e_amount)).toBe(BigInt(r.t_amount));
    // A third listing of the same window adds nothing.
    await w.ingest(w.accounts.a, w.accounts.b);
    expect((await links(w.accounts.a)).rows).toHaveLength(1);
    expect((await links(w.accounts.b)).rows).toHaveLength(1);
  });

  it('K3b home side, through a TEST-LOCAL scoped source that carries the payment ref: the two home rows link to the same two transfers', async () => {
    const w = await simWorld();
    const out = await w.move(1_300n);
    expect(out.status).toBe('settled');
    await w.ingest(w.accounts.a, w.accounts.b, w.accounts.home);
    await w.ingest(w.accounts.a, w.accounts.b, w.accounts.home);
    const h = await links(w.accounts.home);
    // The home is paid by `out` (a credit) and pays `in` (a debit).
    expect(await entries(w.accounts.home)).toBe(2n);
    expect(h.rows.map((r) => [r.direction, r.transfer_id]).sort()).toEqual([['credit', out.transfers.out], ['debit', out.transfers.in]].sort());
    // Each transfer is named by its two rows, one per side, and no other.
    const perTransfer = await db.query<{ transfer_id: string; n: string }>(
      `select transfer_id, count(*) as n from ledger.projection_link l join ledger.projection_entry e on e.id = l.entry_id where e.account_id in ($1, $2, $3) group by transfer_id`,
      [w.accounts.a, w.accounts.b, w.accounts.home],
    );
    expect(perTransfer.rows.map((r) => [r.transfer_id, BigInt(r.n)]).sort()).toEqual([[out.transfers.out, 2n], [out.transfers.in!, 2n]].sort());
  });
});

// The Crowded fake with the per-diem adapter and the institution-banking adapter over it: the production listing paths.
const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
async function crowdedWorld() {
  // A fresh fake numbers its chapters and accounts the same way every time, so each world binds its refs under its own provider name.
  const provider = `crowded${++n}`;
  const at = new Date('2026-12-01T09:00:00Z');
  const fake = new FakeCrowded({ token: TOKEN, pageSize: 5, now: () => at });
  const chapter = fake.seedChapter('Home');
  fake.fund(chapter, 100_000n);
  const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: fake.fetch });
  const perDiem = new CrowdedPerDiemAccounts({ client, hmacKey: 'test-only-mac-key-not-a-secret-0123456789', now: () => at });
  const bank = new CrowdedInstitutionBankingAdapter({ client });
  const home = `h:${chapter}`;
  const w = await enrolments(provider, async (subjectId, k) => {
    const o = await perDiem.openAccount({ subjectId, homeRef: home, owner: { firstName: 'Dovid', lastName: 'Levi', email: `s${k}@example.test`, mobile: `+1415555${1000 + k}`, dateOfBirth: '2004-04-17' } }, `open-key-${String(k).padStart(4, '0')}`);
    if (!('accountRef' in o)) throw new Error('no account');
    return o.accountRef;
  });
  fake.creditWallet(Number(w.a.account.split(':')[2]), 10_000n);
  const svc = new ProjectionService({ db, flags: FLAGS, sources: { per_diem: perDiemSource(perDiem, provider), home: homeSource(bank, provider) } });
  const acct = (kind: 'per_diem' | 'home', subjectId: string, accountRef: string) => ensureAccount(db, { kind, subjectId, accountRef, provider, currency: 'USD', market: 'US', now: day(1) });
  const accounts = { a: await acct('per_diem', w.a.id, w.a.account), b: await acct('per_diem', w.b.id, w.b.account), home: await acct('home', w.inst, chapter) };
  const deps: PerDiemMoveDeps = { db, flags: FLAGS, transfers: new TransferService(db), port: perDiem, provider, homeOf: async () => home };
  return { ...w, fake, client, bank, provider, chapter, accounts, deps, ingest: async (...ids: string[]) => { for (const id of ids) await svc.ingestWindow({ accountId: id, ...WINDOW }); } };
}

describe('the production home source and an originated ACH (T-1448)', () => {
  it('K5 today\'s gap: the real homeSource over the Crowded fake lists the whole chapter and links NO home row of a member-to-member move', async () => {
    const w = await crowdedWorld();
    const out = await runPerDiemMove(w.deps, { workflowId: `p2p-crowded-${w.k}-${uuidv7(day(1))}`, senderEnrolmentId: w.a.id, recipientEnrolmentId: w.b.id, amount: usd(2_500n) }, day(1));
    expect(out.status).toBe('settled');
    await w.ingest(w.accounts.a, w.accounts.b, w.accounts.home);
    await w.ingest(w.accounts.a, w.accounts.b, w.accounts.home);
    // The control: the per-diem side over the same Crowded listing does link, each row to its own leg's transfer.
    expect((await links(w.accounts.a)).rows.map((r) => [r.direction, r.transfer_id])).toEqual([['debit', out.transfers.out]]);
    expect((await links(w.accounts.b)).rows.map((r) => [r.direction, r.transfer_id])).toEqual([['credit', out.transfers.in]]);
    // The home listing is the whole chapter (the wire-in, the sender's funding credit, and both legs on both sides): every row posts, none links.
    expect(await entries(w.accounts.home)).toBe(6n);
    expect((await links(w.accounts.home)).rows).toHaveLength(0);
  });

  it('K4 an originated ACH from the home posts on the home as the ACH debit and its separate fee debit (T-1631); even when a source carries its payment ref and its instruction stored it, neither is linked as a book leg', async () => {
    const w = await crowdedWorld();
    const r = await w.client.post(`/chapters/${w.chapter}/payments`, { type: 'achCounterparty', payments: [{ counterpartyId: 'cp_1', amount: FIVE_DOLLARS, addenda: 'ZUZ-k4', idempotencyKey: '3f1b8f2e-6d0a-4c43-9a57-2f6a3c1d9e10' }] });
    const body = r.data as { id: string; status: string };
    expect(body.status).toBe('pending');
    // The ACH's instruction is an ops.transfer whose bank payment ref is stored under the ACH route's own entity type, not under `perdiem_payment`.
    // (The institution US-funding route stores it under this type; the test makes the transfer so that a link COULD name one.)
    const transfers = new TransferService(db);
    const ach = await transfers.create({ idempotencyKey: `ach-k4-${w.k}-${uuidv7(day(1))}`, kind: 'payout', amount: usd(500n), note: 'originated ACH' }, day(1));
    // The US-funding route's own entity type: "some entity type other than the book-leg one".
    await linkRef(db, { entityType: US_FUNDING_REF_TYPE, entityId: ach.id, provider: w.provider, externalId: body.id });
    // A TEST-LOCAL home source that, unlike the production one (K5), carries a payment ref: the id in the ACH row's own title (`ACH <payment id>`).
    const carrying: ProjectionSource = {
      kind: 'home',
      provider: w.provider,
      async *rows(ref, from, to) {
        for await (const t of w.bank.transactions({ entityRef: ref, from, to })) {
          if (t.postedAt.getTime() >= to.getTime()) continue;
          const m = /^ACH (\S+)$/.exec(t.description);
          yield { transactionRef: t.transactionRef, ...(m ? { paymentRef: m[1]! } : {}), kind: t.kind, amount: t.amount, postedAt: t.postedAt };
        }
      },
      figures: async (ref) => ({ balance: (await w.bank.account(ref)).balance }),
    };
    const refs: string[] = [];
    for await (const row of carrying.rows(w.chapter, day(1), day(3))) if (row.paymentRef !== undefined) refs.push(row.paymentRef);
    expect(refs).toEqual([body.id]);
    const svc = new ProjectionService({ db, flags: FLAGS, sources: { home: carrying } });
    await svc.ingestWindow({ accountId: w.accounts.home, ...WINDOW });
    await svc.ingestWindow({ accountId: w.accounts.home, ...WINDOW });
    // The wire-in credit, the sender's funding credit, the ACH debit and the ACH's separate fee debit are the home's rows; the ACH row carried a ref that an
    // ops.transfer holds, and links nothing; the fee row carries no ref at all.
    expect(await entries(w.accounts.home)).toBe(4n);
    expect((await db.query<{ direction: string }>(`select direction::text as direction from ledger.projection_entry where account_id = $1 order by direction`, [w.accounts.home])).rows.map((x) => x.direction)).toEqual(['credit', 'credit', 'debit', 'debit']);
    expect((await links(w.accounts.home)).rows).toHaveLength(0);
    // The control that makes this assertion able to fail: had the same instruction stored its ref as a book leg's (`perdiem_payment`), the same row WOULD link.
    // (A ref names one entity per provider, so the control re-files the same ref under the book-leg type.)
    await db.query(`update ops.external_ref set entity_type = $1 where provider = $2 and external_id = $3`, [PAYMENT_REF, w.provider, body.id]);
    await svc.ingestWindow({ accountId: w.accounts.home, ...WINDOW });
    expect((await links(w.accounts.home)).rows.map((x) => [x.direction, x.transfer_id])).toEqual([['debit', ach.id]]);
  });
});
