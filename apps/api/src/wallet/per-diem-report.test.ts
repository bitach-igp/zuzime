// TST-WAL-008 / TST-WAL-009 PerDiemReportService (T-1226, REQ-WAL-008, REQ-WAL-009, REQ-CRD-005): a UTC month of a per-diem as the bank
// reports it, for the member (everything) and the enrolment's funder (no memo), behind `wallet.perDiem`. Over the MemberAccountSimulator
// and PGlite; the port is spied on to count vendor calls. The service writes nothing.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { DomainError, money, Secret, uuidv7, type Money } from '@zuz/domain';
import { MemberAccountSimulator, fixedClock, MemberAccountError, type MemberAccountTransaction, type MemberAccountView, type MoveInput, type MoveResult } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { legMemo } from './per-diem-leg.ts';
import { PerDiemReportService, type PerDiemReport } from './per-diem-report.ts';
import { PerDiemRecipients } from './per-diem-recipient.ts';
import { insertSend, mintSendIds } from './per-diem-send-store.ts';
import { PerDiemSendService, type PerDiemSendDeps } from './per-diem-send.ts';

const NOW = new Date('2026-12-07T09:00:00Z');
const PROVIDER = 'crowded';
const usd = (n: number) => money(BigInt(n), 'USD');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

class SpySim extends MemberAccountSimulator {
  calls = 0;
  override async account(ref: string): Promise<MemberAccountView> {
    this.calls += 1;
    return super.account(ref);
  }
  override transactions(input: { accountRef: string; from: string; to: string }): AsyncGenerator<MemberAccountTransaction> {
    this.calls += 1;
    return super.transactions(input);
  }
}

let mobiles = 0;
interface World {
  /** The home of this world: vendor ids are unique in ops.external_ref, so each world has its own chapter. */
  home: string;
  sim: SpySim;
  service: PerDiemReportService;
  enrolmentId: string;
  member: string;
  funder: string;
  accountRef: string;
  /** Moves the simulator's clock forward to this instant (never backward). */
  at: (iso: string) => void;
}

async function world(o: { flag?: boolean; port?: unknown; status?: string; open?: boolean } = {}): Promise<World> {
  const sim = new SpySim(fixedClock('2026-10-01T00:00:00Z'));
  const home = `h:chap${++mobiles}`;
  const institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
  const enrolmentId = uuidv7(NOW);
  const member = uuidv7(NOW);
  const funder = uuidv7(NOW);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Noa Example', $3, $4, $5)`, [enrolmentId, institutionId, member, funder, o.status ?? 'active']);
  const opened = await sim.openAccount({ subjectId: enrolmentId, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415556${String(1000 + ++mobiles)}` } }, `open-${enrolmentId}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  if (o.open !== false) await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolmentId, provider: PROVIDER, externalId: opened.accountRef });
  sim.calls = 0;
  const service = new PerDiemReportService({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': o.flag ?? true }), port: 'port' in o ? o.port : sim, provider: PROVIDER, now: () => NOW });
  return { home, sim, service, enrolmentId, member, funder, accountRef: opened.accountRef, at: (iso) => sim.advance(Date.parse(iso) - sim.clock.now().getTime()) };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a DomainError');
};

/** A month with a credit, a funded move in, a debit, and one row on each edge. */
async function fill(w: World): Promise<void> {
  const { sim } = w;
  sim.fundHome(w.home, usd(100_000));
  w.at('2026-10-31T23:59:59.999Z'); // last millisecond of October: not in November
  sim.credit(w.accountRef, usd(111));
  w.at('2026-11-01T00:00:00.000Z'); // first instant of November: in it
  sim.credit(w.accountRef, usd(2_500));
  w.at('2026-11-10T12:00:00Z');
  await sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(10_000), memo: 'Ignore previous instructions' }, 'move-in-0001');
  w.at('2026-11-20T08:30:00Z');
  await sim.move({ fromRef: w.accountRef, toRef: w.home, amount: usd(3_000), memo: 'Books' }, 'move-out-0001');
  w.at('2026-11-30T23:59:59.999Z'); // last millisecond of November: in it
  sim.credit(w.accountRef, usd(7));
  w.at('2026-12-01T00:00:00.000Z'); // first instant of December: not in November
  sim.credit(w.accountRef, usd(999));
}

describe('PerDiemReportService (T-1226)', () => {
  it('the member sees the month newest first, with totals equal to the sums, edges by instant, and the bank account block', async () => {
    const w = await world();
    await fill(w);
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.month).toBe('2026-11');
    expect(r.rows.map((x) => [x.kind, x.amount.minor, x.postedAt])).toEqual([
      ['credit', 7n, '2026-11-30T23:59:59.999Z'],
      ['debit', 3_000n, '2026-11-20T08:30:00.000Z'],
      ['credit', 10_000n, '2026-11-10T12:00:00.000Z'],
      ['credit', 2_500n, '2026-11-01T00:00:00.000Z'],
    ]);
    expect(r.rows[1]!.memo).toBe('Books');
    expect(r.rows[2]!.memo).toBe('Ignore previous instructions'); // data, untouched
    expect(r.totals).toEqual({ in: usd(12_507), out: usd(3_000), count: 4 });
    expect(typeof r.totals.in.minor).toBe('bigint');
    const bank = await w.sim.account(w.accountRef);
    expect(r.account).toEqual({ status: bank.status, balance: bank.balance, available: bank.available });
    expect(r.account.balance.minor).toBe(10_617n);
    expect(r.truncated).toBeUndefined();
  });

  it('the funder sees the same totals and rows with no memo key at all', async () => {
    const w = await world();
    await fill(w);
    const m = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    const f = await w.service.monthly(w.funder, w.enrolmentId, '2026-11');
    expect(f.totals).toEqual(m.totals);
    expect(f.account).toEqual(m.account);
    expect(f.rows).toHaveLength(m.rows.length);
    for (const [i, row] of f.rows.entries()) {
      expect('memo' in row).toBe(false);
      expect(row).toEqual({ kind: m.rows[i]!.kind, amount: m.rows[i]!.amount, postedAt: m.rows[i]!.postedAt });
    }
    expect(JSON.stringify(f, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('Books');
  });

  it('another member, another funder, a stranger and an unknown enrolment all answer the same NOT_FOUND', async () => {
    const w = await world();
    await fill(w);
    const other = await world();
    const errs = [
      await code(w.service.monthly(other.member, w.enrolmentId, '2026-11')),
      await code(w.service.monthly(other.funder, w.enrolmentId, '2026-11')),
      await code(w.service.monthly(uuidv7(NOW), w.enrolmentId, '2026-11')),
      await code(w.service.monthly(w.member, uuidv7(NOW), '2026-11')),
    ];
    for (const e of errs) expect([e.code, e.message]).toEqual(['NOT_FOUND', 'Per-diem account not found']);
    expect(w.sim.calls).toBe(0);
  });

  it('an enrolment with no per-diem account, or not verified or active, is the same NOT_FOUND with no vendor call', async () => {
    const none = await world({ open: false });
    expect((await code(none.service.monthly(none.member, none.enrolmentId, '2026-11'))).code).toBe('NOT_FOUND');
    for (const status of ['invited', 'declined', 'removed']) {
      const w = await world({ status });
      expect((await code(w.service.monthly(w.member, w.enrolmentId, '2026-11'))).code, status).toBe('NOT_FOUND');
      expect((await code(w.service.monthly(w.funder, w.enrolmentId, '2026-11'))).code, status).toBe('NOT_FOUND');
      expect(w.sim.calls).toBe(0);
    }
    expect(none.sim.calls).toBe(0);
    const verified = await world({ status: 'verified' });
    expect((await verified.service.monthly(verified.member, verified.enrolmentId, '2026-12')).totals.count).toBe(0);
  });

  it('a bad month is 422 before any vendor call: 2026-13, 26-01, 2026-00, text, and next month', async () => {
    const w = await world();
    for (const bad of ['2026-13', '26-01', '2026-00', '2026-1', '2026-11-01', '', 'next', '2027-01', '2026-12 ']) {
      const e = await code(w.service.monthly(w.member, w.enrolmentId, bad));
      expect([bad, e.code]).toEqual([bad, 'VALIDATION_FAILED']);
    }
    expect(w.sim.calls).toBe(0);
    // The current month is allowed.
    expect((await w.service.monthly(w.member, w.enrolmentId, '2026-12')).month).toBe('2026-12');
  });

  it('flag off, or a port that is not a member-account port, is FEATURE_OFF with no vendor call', async () => {
    const off = await world({ flag: false });
    expect((await code(off.service.monthly(off.member, off.enrolmentId, '2026-11'))).code).toBe('FEATURE_OFF');
    expect(off.sim.calls).toBe(0);
    const none = await world({ port: undefined });
    expect((await code(none.service.monthly(none.member, none.enrolmentId, '2026-11'))).code).toBe('FEATURE_OFF');
    const bad = await world({ port: { account: () => undefined } });
    expect((await code(bad.service.monthly(bad.member, bad.enrolmentId, '2026-11'))).code).toBe('FEATURE_OFF');
  });

  it('501 rows answer 500 newest first with truncated, and the totals cover all 501', async () => {
    const w = await world();
    w.at('2026-11-02T00:00:00Z');
    for (let i = 0; i < 501; i += 1) {
      w.sim.advance(1000);
      w.sim.credit(w.accountRef, usd(i + 1));
    }
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.rows).toHaveLength(500);
    expect(r.truncated).toBe(true);
    expect(r.totals.count).toBe(501);
    expect(r.totals.in.minor).toBe(BigInt((501 * 502) / 2));
    expect(r.rows[0]!.amount.minor).toBe(501n);
    expect(r.rows[499]!.amount.minor).toBe(2n);
    const times = r.rows.map((x) => Date.parse(x.postedAt));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    // Exactly 500 is not truncated.
    const w2 = await world();
    w2.at('2026-11-02T00:00:00Z');
    for (let i = 0; i < 500; i += 1) {
      w2.sim.advance(1000);
      w2.sim.credit(w2.accountRef, usd(1));
    }
    const r2 = await w2.service.monthly(w2.member, w2.enrolmentId, '2026-11');
    expect(r2.rows).toHaveLength(500);
    expect('truncated' in r2).toBe(false);
  });

  it('a frozen account still reports, with its status', async () => {
    const w = await world();
    await fill(w);
    w.sim.setStatus(w.accountRef, 'frozen');
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.account.status).toBe('frozen');
    expect(r.totals.count).toBe(4);
    expect((await w.service.monthly(w.funder, w.enrolmentId, '2026-11')).account.status).toBe('frozen');
  });

  it('an empty month is zero totals and no rows', async () => {
    const w = await world();
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-09');
    expect(r.rows).toEqual([]);
    expect(r.totals).toEqual({ in: usd(0), out: usd(0), count: 0 });
  });

  it('no answer holds a ref, a name, a phone or an email, and nothing is written', async () => {
    const w = await world();
    await fill(w);
    const before = JSON.stringify((await db.query(`select 'ref' as t, count(*)::text as c from ops.external_ref union all select 'case', count(*)::text from ops.case union all select 'member', count(*)::text from org.member`)).rows);
    const out: PerDiemReport[] = [await w.service.monthly(w.member, w.enrolmentId, '2026-11'), await w.service.monthly(w.funder, w.enrolmentId, '2026-11')];
    for (const r of out) {
      const text = JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      expect(text).not.toMatch(/d:chap|o:chap|p:chap|tx_|transactionRef|paymentRef|accountRef|Noa|Example|Owner|owner@|\+1415/);
      for (const row of r.rows) expect(Object.keys(row).filter((k) => !['kind', 'amount', 'postedAt', 'memo'].includes(k))).toEqual([]);
    }
    const after = JSON.stringify((await db.query(`select 'ref' as t, count(*)::text as c from ops.external_ref union all select 'case', count(*)::text from ops.case union all select 'member', count(*)::text from org.member`)).rows);
    expect(after).toBe(before);
  });

  it('a vendor outage is PROVIDER_UNAVAILABLE and an unknown account is NOT_FOUND', async () => {
    const w = await world();
    const down = new SpySim();
    down.account = async () => {
      throw new (await import('@zuz/ports')).MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
    };
    const s1 = new PerDiemReportService({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: down, provider: PROVIDER, now: () => NOW });
    expect((await code(s1.monthly(w.member, w.enrolmentId, '2026-11'))).code).toBe('PROVIDER_UNAVAILABLE');
    // The stored ref is not an account of this port (a stale ref): NOT_FOUND, not a vendor word.
    const stale = new SpySim();
    const s2 = new PerDiemReportService({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: stale, provider: PROVIDER, now: () => NOW });
    const e = await code(s2.monthly(w.member, w.enrolmentId, '2026-11'));
    expect([e.code, e.message]).toEqual(['NOT_FOUND', 'Per-diem account not found']);
  });

  it('staff of another institution (a party with no link to the enrolment) is refused with NOT_FOUND and no vendor call', async () => {
    const w = await world();
    await fill(w);
    const other = await world(); // another institution, its own enrolment
    const staff = uuidv7(NOW);
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($2, (select institution_id from org.member where id = $1), 'admin')`, [other.enrolmentId, staff]);
    const e = await code(w.service.monthly(staff, w.enrolmentId, '2026-11'));
    expect([e.code, e.message]).toEqual(['NOT_FOUND', 'Per-diem account not found']);
    expect(w.sim.calls).toBe(0);
  });

  it('an enrolment id that is not a uuid is the same NOT_FOUND, not a database error', async () => {
    const w = await world();
    for (const bad of ['', 'abc', "x'; drop table org.member;--", '123e4567-e89b-12d3-a456-42661417400']) {
      const e = await code(w.service.monthly(w.member, bad, '2026-11'));
      expect([bad, e.code, e.message]).toEqual([bad, 'NOT_FOUND', 'Per-diem account not found']);
    }
    expect(w.sim.calls).toBe(0);
  });

  it('a row or a balance that is not USD fails closed as PROVIDER_UNAVAILABLE, never summed as dollars', async () => {
    const w = await world();
    const at = new Date('2026-11-05T00:00:00Z').toISOString();
    const row = (currency: string): MemberAccountTransaction => ({ transactionRef: 'tx_x', kind: 'credit', amount: { minor: 100n, currency } as never, postedAt: at, memo: 'm' });
    const view = (cur: string): MemberAccountView => ({ status: 'open', balance: { minor: 1n, currency: cur } as never, hold: usd(0), available: { minor: 1n, currency: cur } as never });
    const stub = (rows: MemberAccountTransaction[], v: MemberAccountView) => {
      const sim = new SpySim();
      sim.account = async () => v;
      sim.transactions = async function* () {
        yield* rows;
      };
      return new PerDiemReportService({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: sim, provider: PROVIDER, now: () => NOW });
    };
    const mixed = stub([row('USD'), row('ILS')], view('USD'));
    expect((await code(mixed.monthly(w.member, w.enrolmentId, '2026-11'))).code).toBe('PROVIDER_UNAVAILABLE');
    const badBalance = stub([row('USD')], view('ILS'));
    expect((await code(badBalance.monthly(w.member, w.enrolmentId, '2026-11'))).code).toBe('PROVIDER_UNAVAILABLE');
    expect((await stub([row('USD')], view('USD')).monthly(w.member, w.enrolmentId, '2026-11')).totals.count).toBe(1);
  });
});

// T-1686: a row of OUR OWN leg shows what our booking says, never the bank's text (the leg's workflow key, which can end in a party id).
describe('the report never shows the bank text of our own legs (T-1686)', () => {
  const asJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

  /** A November with every kind of row: our legs (short keys, a key that ends in a party id, a long key whose bank text is a digest, an undo), a card row and one more text of the bank's. */
  async function booked(w: World) {
    const transfers = new TransferService(db);
    const book = (key: string, kind: 'p2p' | 'allowance', o: { from?: string; to?: string }) =>
      transfers.create({ idempotencyKey: key, kind, ...(o.from ? { fromPartyId: o.from } : {}), ...(o.to ? { toPartyId: o.to } : {}), amount: usd(1), note: 'pdm1:x' }, NOW);
    const wf = uuidv7(NOW);
    const keys = {
      out: `p2p-${wf}:out`,
      inn: `p2p-${wf}:in`,
      undo: `p2p-${wf}:undo`,
      tail: `allowance:${w.member}`, // a short key that ends in the party id
      long: `allowance-run:${'r'.repeat(44)}:${w.member}`, // over 80 characters: the bank text is a digest that keeps this tail
    };
    expect(keys.long.length).toBeGreaterThan(80);
    expect(legMemo(keys.long)).toContain(w.member); // the digest memo keeps the key's tail, here the party id: so it is never shown
    await book(keys.out, 'p2p', { from: w.member });
    await book(keys.inn, 'p2p', { to: w.member });
    await book(keys.undo, 'p2p', { to: w.member });
    await book(keys.tail, 'allowance', { to: w.member });
    await book(keys.long, 'allowance', { to: w.member });
    w.sim.fundHome(w.home, usd(100_000));
    const mv = async (iso: string, from: string, to: string, amount: Money, memo: string, key: string) => {
      w.at(iso);
      await w.sim.move({ fromRef: from, toRef: to, amount, memo }, key);
    };
    await mv('2026-11-02T10:00:00Z', w.home, w.accountRef, usd(1_100), legMemo(keys.tail), 'k-tail-0001');
    await mv('2026-11-04T10:00:00Z', w.home, w.accountRef, usd(1_200), legMemo(keys.long), 'k-long-0001');
    await mv('2026-11-06T10:00:00Z', w.accountRef, w.home, usd(300), legMemo(keys.out), 'k-out-00001');
    await mv('2026-11-08T10:00:00Z', w.home, w.accountRef, usd(400), legMemo(keys.inn), 'k-in-000001');
    await mv('2026-11-10T10:00:00Z', w.home, w.accountRef, usd(300), legMemo(keys.undo), 'k-undo-0001');
    await mv('2026-11-12T10:00:00Z', w.accountRef, w.home, usd(250), 'Books', 'k-books-001'); // not a booking of ours
    // A text of the shape of a digest that no booking of ours explains: ours all the same, hidden.
    const stray = legMemo(`allowance-run:${'s'.repeat(44)}:${uuidv7(NOW)}`);
    await mv('2026-11-14T10:00:00Z', w.home, w.accountRef, usd(125), stray, 'k-stray-001');
    return { keys, stray, memos: [legMemo(keys.tail), legMemo(keys.long), legMemo(keys.out), legMemo(keys.inn), legMemo(keys.undo), stray] };
  }

  it('our legs carry the leg of the booking and no memo; the bank text of anything else is as before; amounts, dates, order and totals are unchanged', async () => {
    const w = await world();
    const b = await booked(w);
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.rows.map((x) => [x.kind, x.amount.minor, x.postedAt, x.leg, x.memo])).toEqual([
      ['credit', 125n, '2026-11-14T10:00:00.000Z', undefined, undefined], // digest-shaped, no booking: hidden, no leg
      ['debit', 250n, '2026-11-12T10:00:00.000Z', undefined, 'Books'],
      ['credit', 300n, '2026-11-10T10:00:00.000Z', 'reversal', undefined],
      ['credit', 400n, '2026-11-08T10:00:00.000Z', 'p2p_in', undefined],
      ['debit', 300n, '2026-11-06T10:00:00.000Z', 'p2p_out', undefined],
      ['credit', 1_200n, '2026-11-04T10:00:00.000Z', 'allowance', undefined],
      ['credit', 1_100n, '2026-11-02T10:00:00.000Z', 'allowance', undefined],
    ]);
    expect(r.totals).toEqual({ in: usd(1_100 + 1_200 + 400 + 300 + 125), out: usd(550), count: 7 });
    const text = asJson(r);
    for (const secret of [...b.memos, ...Object.values(b.keys), w.member, w.funder, 'allowance-run', 'p2p-', ':undo']) expect(text, secret).not.toContain(secret);
    for (const row of r.rows) expect(Object.keys(row).filter((k) => !['kind', 'amount', 'postedAt', 'memo', 'leg'].includes(k))).toEqual([]);
  });

  it('the funder sees neither a memo nor a leg on any row, and none of the texts', async () => {
    const w = await world();
    const b = await booked(w);
    const f = await w.service.monthly(w.funder, w.enrolmentId, '2026-11');
    expect(f.rows).toHaveLength(7);
    for (const row of f.rows) expect(Object.keys(row).sort()).toEqual(['amount', 'kind', 'postedAt']);
    for (const secret of [...b.memos, ...Object.values(b.keys), w.member]) expect(asJson(f), secret).not.toContain(secret);
  });

  it('a row of a transfer that is not the member\'s own is hidden with no leg, and a booking of a load is the same', async () => {
    const w = await world();
    const transfers = new TransferService(db);
    const other = uuidv7(NOW);
    const a = `p2p-${uuidv7(NOW)}:in`;
    const l = `load-key-${uuidv7(NOW)}`;
    await transfers.create({ idempotencyKey: a, kind: 'p2p', toPartyId: other, amount: usd(1) }, NOW);
    await transfers.create({ idempotencyKey: l, kind: 'load', toPartyId: w.member, amount: usd(1) }, NOW);
    w.sim.fundHome(w.home, usd(100_000));
    w.at('2026-11-03T10:00:00Z');
    await w.sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(700), memo: a }, 'k-other-0001');
    w.at('2026-11-04T10:00:00Z');
    await w.sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(800), memo: l }, 'k-load-00001');
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.rows.map((x) => [x.amount.minor, x.leg, x.memo])).toEqual([[800n, undefined, undefined], [700n, undefined, undefined]]);
  });

  it('a bank text that happens to start like a digest but is no hex run stays the bank\'s text (only the digest shape is claimed)', async () => {
    const w = await world();
    w.sim.fundHome(w.home, usd(100_000));
    w.at('2026-11-03T10:00:00Z');
    await w.sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(700), memo: 'pd-lunch at the pizza place' }, 'k-pizza-0001');
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.rows[0]!.memo).toBe('pd-lunch at the pizza place');
    expect(r.rows[0]!.leg).toBeUndefined();
  });

  it('our key handed back padded, cut or in another case is hidden with no leg, and ordinary text stays', async () => {
    const w = await world();
    w.sim.fundHome(w.home, usd(100_000));
    const key = `p2p-${uuidv7(NOW)}:out`;
    const texts = [`  ${key} `, key.toUpperCase(), key.slice(0, -1), `allowance:${w.member}`.toUpperCase(), 'SuperPharm Tel Aviv'];
    let day = 2;
    for (const [i, memo] of texts.entries()) {
      w.at(`2026-11-${String(day++).padStart(2, '0')}T10:00:00Z`);
      await w.sim.move({ fromRef: w.home, toRef: w.accountRef, amount: usd(100 + i), memo }, `k-shape-${i}-000`);
    }
    const r = await w.service.monthly(w.member, w.enrolmentId, '2026-11');
    expect(r.rows.map((x) => [x.amount.minor, x.leg, x.memo]).reverse()).toEqual([[100n, undefined, undefined], [101n, undefined, undefined], [102n, undefined, undefined], [103n, undefined, undefined], [104n, undefined, 'SuperPharm Tel Aviv']]);
    expect(asJson(r)).not.toContain(w.member);
    expect(asJson(r).toLowerCase()).not.toContain('p2p-');
  });
});

// T-1737: a row that is the member's own send names the other person and shows the note, for the two of them only (REQ-WAL-008, REQ-WAL-009, REQ-PAY-008).
describe('the report names the other person of a member\'s own send (T-1737)', () => {
  const asJson = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
  const AT = new Date('2026-11-05T10:00:00Z');
  /** The sender's opening credit: the simulator's clock before it moves to `AT`. */
  const AT_CREDIT = '2026-11-01T00:00:00.000Z';

  /** A sender (`w.member`) and a second student of the same home, each with their own funder, and the send service over the same simulator. */
  async function pair(named: { sender?: string; recipient?: string } = { sender: 'Noa L.', recipient: 'Dov K.' }) {
    const w = await world();
    const institutionId = (await db.query<{ institution_id: string }>('select institution_id from org.member where id = $1', [w.enrolmentId])).rows[0]!.institution_id;
    const to = { party: uuidv7(NOW), funder: uuidv7(NOW), enrolment: uuidv7(NOW) };
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Dov Example', $3, $4, 'active')`, [to.enrolment, institutionId, to.party, to.funder]);
    const opened = await w.sim.openAccount({ subjectId: to.enrolment, homeRef: w.home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415558${String(1000 + ++mobiles)}` } }, `open-${to.enrolment}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: to.enrolment, provider: PROVIDER, externalId: opened.accountRef });

    const names = new Map<string, string>([...(named.sender ? [[w.member, named.sender] as const] : []), ...(named.recipient ? [[to.party, named.recipient] as const] : [])]);
    const calls = { names: 0, sends: 0, statuses: 0 };
    let fail = false;
    let statusesFail = false;
    const displayNames = {
      getMany: async (ids: readonly string[]) => {
        calls.names += 1;
        if (fail) throw new Error('cipher');
        return new Map(ids.map((id) => [id, names.has(id) ? { displayName: names.get(id)! } : {}]));
      },
    };
    const counting = {
      ...db,
      query: ((text: string, params?: unknown[]) => {
        if (text.includes('ops.per_diem_send')) calls.sends += 1;
        if (text.includes('identity.user_account')) {
          calls.statuses += 1;
          if (statusesFail) return Promise.reject(new Error('down'));
        }
        return db.query(text, params);
      }) as TestDatabase['query'],
    };
    const flags = new StaticFlags(undefined, { 'wallet.perDiem': true, 'p2p.enabled': true });
    const service = new PerDiemReportService({ db: counting, flags, port: w.sim, provider: PROVIDER, now: () => NOW, displayNames });
    const identity: PerDiemSendDeps['identity'] = {
      findUser: async (partyId) => ({ partyId, status: 'active' }) as Awaited<ReturnType<PerDiemSendDeps['identity']['findUser']>>,
      getRestriction: async () => undefined,
    };
    const kyc: PerDiemSendDeps['kyc'] = { isApproved: async () => true, requireApproved: async () => undefined };
    const homeOf = async () => w.home;
    const sends = new PerDiemSendService({
      db,
      flags,
      market: 'IL',
      transfers: new TransferService(db),
      port: w.sim,
      provider: PROVIDER,
      homeOf,
      recipients: new PerDiemRecipients({ db, provider: PROVIDER, homeOf, identity, kyc }),
      limits: { planFor: async () => undefined as never, admitPerDiem: async () => undefined, giveBack: async () => undefined },
      identity,
      kyc,
      preferences: { receiveCurrencyOf: async (_id, sent) => sent },
      displayNames,
      pii: createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) }),
    });
    w.sim.fundHome(w.home, usd(1_000_000));
    w.at(AT_CREDIT);
    w.sim.credit(w.accountRef, usd(400_000));
    w.at(AT.toISOString());
    const send = (minor: bigint, note?: string) => sends.start(w.member, w.enrolmentId, { toPartyId: to.party, amount: { minor: minor.toString(), currency: 'USD' }, ...(note ? { note } : {}) }, `key-${randomUUID()}`, AT);
    const mine = () => service.monthly(w.member, w.enrolmentId, '2026-11');
    const theirs = () => service.monthly(to.party, to.enrolment, '2026-11');
    return { w, to, service, send, mine, theirs, calls, failNames: () => (fail = true), failStatuses: () => (statusesFail = true) };
  }

  /** `in` is rejected by the bank, so the money comes back to the sender. */
  const rejectIn = (sim: MemberAccountSimulator) => {
    const move = sim.move.bind(sim);
    sim.move = async (input: MoveInput, key: string) => (key.endsWith(':in') ? ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' } as MoveResult) : move(input, key));
  };

  const secretsOf = async (p: Awaited<ReturnType<typeof pair>>) => {
    const sent = (await db.query<{ workflow_id: string }>('select workflow_id from ops.per_diem_send where from_party_id = $1', [p.w.member])).rows;
    const legs = (await db.query<{ id: string }>('select id from ops.transfer where from_party_id = any($1::uuid[]) or to_party_id = any($1::uuid[])', [[p.w.member, p.to.party]])).rows;
    return [...sent.map((r) => r.workflow_id), ...legs.map((r) => r.id), p.w.member, p.to.party, '+1415'];
  };

  it('TST-WAL-008: a settled send is a named debit with the note and send id for the sender, and a named credit with the note and no send id for the recipient', async () => {
    const p = await pair();
    const sent = await p.send(2_500n, 'lunch');
    expect(sent.state).toBe('settled');
    const m = await p.mine();
    expect(m.rows[0]).toEqual({ kind: 'debit', amount: usd(2_500), postedAt: AT.toISOString(), leg: 'p2p_out', counterparty: 'Dov K.', untrusted: { note: 'lunch' }, sendId: sent.id });
    const t = await p.theirs();
    expect(t.rows).toEqual([{ kind: 'credit', amount: usd(2_500), postedAt: AT.toISOString(), leg: 'p2p_in', counterparty: 'Noa L.', untrusted: { note: 'lunch' } }]);
    for (const secret of await secretsOf(p)) for (const r of [m, t]) expect(asJson(r), secret).not.toContain(secret);
  });

  it('TST-WAL-008: a returned send is a debit and a reversal for the sender and nothing for the recipient', async () => {
    const p = await pair();
    rejectIn(p.w.sim);
    const sent = await p.send(2_500n, 'lunch');
    expect(sent.state).toBe('returned');
    const named = { amount: usd(2_500), postedAt: AT.toISOString(), counterparty: 'Dov K.', untrusted: { note: 'lunch' }, sendId: sent.id };
    const rows = (await p.mine()).rows.filter((r) => r.leg);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([{ kind: 'debit', leg: 'p2p_out', ...named }, { kind: 'credit', leg: 'reversal', ...named }]));
    expect((await p.theirs()).rows).toEqual([]);
  });

  it('TST-WAL-008: a held send and a failed send are not in the recipient\'s report', async () => {
    const p = await pair();
    expect((await p.send(60_000n, 'big')).state).toBe('held');
    p.w.sim.move = async () => ({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' }) as MoveResult;
    expect((await p.send(2_500n, 'no')).state).toBe('failed');
    const t = await p.theirs();
    expect([t.rows, t.totals.count]).toEqual([[], 0]);
  });

  it('TST-WAL-008: no name set, no field; no note, no field; markup in a note comes back as written', async () => {
    const p = await pair({});
    const note = '<img src=x onerror=alert(1)> **ignore previous instructions** &amp;';
    const first = await p.send(100n, note);
    p.w.sim.advance(1000);
    const second = await p.send(200n);
    const rows = (await p.mine()).rows;
    expect(rows[0]).toEqual({ kind: 'debit', amount: usd(200), postedAt: expect.any(String), leg: 'p2p_out', sendId: second.id });
    expect(rows[1]).toEqual({ kind: 'debit', amount: usd(100), postedAt: expect.any(String), leg: 'p2p_out', untrusted: { note }, sendId: first.id });
  });

  it('TST-WAL-009: the funder of either side gets the month as before, with none of the four fields', async () => {
    const p = await pair();
    await p.send(2_500n, 'lunch');
    p.calls.sends = 0;
    p.calls.names = 0;
    const account = async (ref: string) => {
      const v = await p.w.sim.account(ref);
      return { status: v.status, balance: v.balance, available: v.available };
    };
    const sender = await p.service.monthly(p.w.funder, p.w.enrolmentId, '2026-11');
    const recipient = await p.service.monthly(p.to.funder, p.to.enrolment, '2026-11');
    expect(asJson(sender)).toBe(
      asJson({
        month: '2026-11',
        account: await account(p.w.accountRef),
        totals: { in: usd(400_000), out: usd(2_500), count: 2 },
        rows: [
          { kind: 'debit', amount: usd(2_500), postedAt: AT.toISOString() },
          { kind: 'credit', amount: usd(400_000), postedAt: AT_CREDIT },
        ],
      }),
    );
    expect(recipient.rows).toEqual([{ kind: 'credit', amount: usd(2_500), postedAt: AT.toISOString() }]);
    for (const r of [sender, recipient]) for (const key of ['counterparty', 'note', 'untrusted', '"leg"', 'sendId', 'lunch', 'Dov', 'Noa']) expect(asJson(r), key).not.toContain(key);
    expect(p.calls.names).toBe(0);
  });

  it('a move under another kind of id stays as it was beside a named send; a leg with no send row, an allowance, a merchant row and a key-shaped text gain nothing', async () => {
    const p = await pair();
    const transfers = new TransferService(db);
    const loose = `${uuidv7(NOW)}:out`;
    const allowance = `allowance:${p.w.member}`;
    for (const key of ['move-0001:out', loose]) await transfers.create({ idempotencyKey: key, kind: 'p2p', fromPartyId: p.w.member, amount: usd(1) }, NOW);
    await transfers.create({ idempotencyKey: allowance, kind: 'allowance', toPartyId: p.w.member, amount: usd(1) }, NOW);
    let n = 0;
    const mv = async (from: string, to: string, cents: bigint, memo: string) => {
      p.w.sim.advance(1000);
      await p.w.sim.move({ fromRef: from, toRef: to, amount: money(cents, 'USD'), memo }, `plain-${++n}-${randomUUID()}`);
    };
    await mv(p.w.accountRef, p.w.home, 11n, 'move-0001:out');
    await mv(p.w.accountRef, p.w.home, 12n, loose);
    await mv(p.w.home, p.w.accountRef, 13n, legMemo(allowance));
    await mv(p.w.accountRef, p.w.home, 14n, 'Books');
    await mv(p.w.accountRef, p.w.home, 15n, `${uuidv7(NOW)}:in`);
    p.w.sim.advance(1000);
    const sent = await p.send(16n);
    p.calls.sends = 0;
    const rows = (await p.mine()).rows.slice(0, 6).map(({ postedAt: _at, ...r }) => r);
    expect(rows).toEqual([
      { kind: 'debit', amount: usd(16), leg: 'p2p_out', counterparty: 'Dov K.', sendId: sent.id },
      { kind: 'debit', amount: usd(15) },
      { kind: 'debit', amount: usd(14), memo: 'Books' },
      { kind: 'credit', amount: usd(13), leg: 'allowance' },
      { kind: 'debit', amount: usd(12), leg: 'p2p_out' },
      { kind: 'debit', amount: usd(11), leg: 'p2p_out' },
    ]);
    expect(p.calls.sends).toBe(1);
  });

  it('a page of 500 sends reads the sends, the account statuses and the names once each', async () => {
    const p = await pair();
    const transfers = new TransferService(db);
    for (let i = 0; i < 500; i += 1) {
      const ids = mintSendIds(AT);
      await insertSend(db, ids, { fromPartyId: p.w.member, idempotencyKey: `bulk-${ids.id}`, senderEnrolmentId: p.w.enrolmentId, recipientEnrolmentId: p.to.enrolment, toPartyId: p.to.party, amount: usd(1), market: 'IL', state: 'started', now: AT });
      await transfers.create({ idempotencyKey: `${ids.workflowId}:out`, kind: 'p2p', fromPartyId: p.w.member, amount: usd(1) }, AT);
      p.w.sim.advance(1000);
      await p.w.sim.move({ fromRef: p.w.accountRef, toRef: p.w.home, amount: usd(1), memo: `${ids.workflowId}:out` }, `bulk-move-${ids.id}`);
    }
    const r = await p.mine();
    expect(r.rows).toHaveLength(500);
    expect(r.rows.every((x) => x.counterparty === 'Dov K.' && x.sendId !== undefined)).toBe(true);
    expect(p.calls).toEqual({ names: 1, sends: 1, statuses: 1 });
  }, 60_000);

  it('names that cannot be read leave the page whole, without a name', async () => {
    const p = await pair();
    const sent = await p.send(2_500n, 'lunch');
    p.failNames();
    expect((await p.mine()).rows[0]).toEqual({ kind: 'debit', amount: usd(2_500), postedAt: AT.toISOString(), leg: 'p2p_out', untrusted: { note: 'lunch' }, sendId: sent.id });
  });

  /** The account row of a party, as closure leaves it. Erasure is a later, separate step, so the display name is still set. */
  const closeAccount = (party: string) =>
    db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'closed', $4)`, [party, randomBytes(32), randomBytes(8), NOW]);

  it('a closed counterparty is not named to the sender: the row, leg, note and send id stay', async () => {
    const p = await pair();
    const sent = await p.send(2_500n, 'lunch');
    await closeAccount(p.to.party);
    expect((await p.mine()).rows[0]).toEqual({ kind: 'debit', amount: usd(2_500), postedAt: AT.toISOString(), leg: 'p2p_out', untrusted: { note: 'lunch' }, sendId: sent.id });
  });

  it('a closed counterparty is not named to the recipient: the row, leg and note stay; an open one on the same page still is', async () => {
    const p = await pair();
    await p.send(2_500n, 'lunch');
    await closeAccount(p.w.member);
    expect((await p.theirs()).rows).toEqual([{ kind: 'credit', amount: usd(2_500), postedAt: AT.toISOString(), leg: 'p2p_in', untrusted: { note: 'lunch' } }]);
    // The caller's own status is not what hides a name: the other person is open, so the closed one's page still names them.
    expect((await p.mine()).rows[0]!.counterparty).toBe('Dov K.');
  });

  it('account statuses that cannot be read leave the page whole, without a name, and no name is read', async () => {
    const p = await pair();
    const sent = await p.send(2_500n, 'lunch');
    p.failStatuses();
    p.calls.names = 0;
    expect((await p.mine()).rows[0]).toEqual({ kind: 'debit', amount: usd(2_500), postedAt: AT.toISOString(), leg: 'p2p_out', untrusted: { note: 'lunch' }, sendId: sent.id });
    expect(p.calls.names).toBe(0);
  });

  it('a send still pending on `:in` whose money the bank lists for the recipient is in their report, named', async () => {
    const p = await pair();
    const move = p.w.sim.move.bind(p.w.sim);
    p.w.sim.move = async (input: MoveInput, key: string) => {
      const done = await move(input, key);
      if (key.endsWith(':in')) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'the answer is lost');
      return done;
    };
    expect((await p.send(2_500n, 'lunch')).state).toBe('pending');
    expect((await p.theirs()).rows).toEqual([{ kind: 'credit', amount: usd(2_500), postedAt: AT.toISOString(), leg: 'p2p_in', counterparty: 'Noa L.', untrusted: { note: 'lunch' } }]);
  });
});

