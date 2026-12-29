// TST-WAL-008 T-1686 (REQ-WAL-008, REQ-WAL-009): which rows of a per-diem report are OUR OWN legs. A leg's bank text is the leg's workflow key (or its
// digest, `legMemo`), so a row whose text is one is never shown as text; the member sees what our booking says (the leg's kind) instead. The bank text is
// used only to find the booking. Over PGlite, with the real TransferService.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { fixedClock, MemberAccountSimulator } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { legMemo } from './per-diem-leg.ts';
import { PerDiemReportService } from './per-diem-report.ts';
import { legOf, looksLikeKey, ownMemos, ownSends } from './per-diem-row-legs.ts';
import { insertSend, mintSendIds } from './per-diem-send-store.ts';
import { topUpKey } from './per-diem-topup.ts';

const NOW = new Date('2026-12-08T09:00:00Z');
const usd = (minor: bigint) => money(minor, 'USD');

let db: TestDatabase;
let transfers: TransferService;
beforeAll(async () => {
  db = await createTestDatabase();
  transfers = new TransferService(db);
}, 60_000);
afterAll(() => db.close());

const book = (key: string, kind: 'p2p' | 'allowance', o: { from?: string; to?: string }) =>
  transfers.create({ idempotencyKey: key, kind, ...(o.from ? { fromPartyId: o.from } : {}), ...(o.to ? { toPartyId: o.to } : {}), amount: usd(500n), note: 'x' }, NOW);

describe('ownMemos and legOf (T-1686)', () => {
  it('a short workflow key is found by the key itself; a p2p leg reads from the row kind and an undo is a reversal', async () => {
    const me = uuidv7(NOW);
    const out = `wf-short-${uuidv7(NOW)}:out`;
    const inn = `wf-short-${uuidv7(NOW)}:in`;
    const undo = `wf-short-${uuidv7(NOW)}:undo`;
    await book(out, 'p2p', { from: me });
    await book(inn, 'p2p', { to: me });
    await book(undo, 'p2p', { to: me });
    const found = await ownMemos(db, me, [out, inn, undo, 'Books']);
    expect([...found.keys()].sort()).toEqual([out, inn, undo].sort());
    expect(legOf(found.get(out)!, 'debit')).toBe('p2p_out');
    expect(legOf(found.get(inn)!, 'credit')).toBe('p2p_in');
    expect(legOf(found.get(undo)!, 'credit')).toBe('reversal');
  });

  it('an allowance key that ends in a 37-character party id is over 80 characters, so the bank text is a digest: found through legMemo', async () => {
    const me = uuidv7(NOW);
    const key = `allowance:${'r'.repeat(40)}:${me}x`; // the party id is the tail
    expect(key.length).toBeGreaterThan(80);
    await book(key, 'allowance', { to: me });
    const memo = legMemo(key);
    expect(memo).not.toBe(key);
    expect(memo).toContain(me); // legMemo keeps the tail of the key, so the bank's text names the party, which is why it is never shown
    const found = await ownMemos(db, me, [memo]);
    expect(found.has(memo)).toBe(true);
    expect(legOf(found.get(memo)!, 'credit')).toBe('allowance');
  });

  it('text that is no booking of ours (a card merchant, an instruction) is not found: the bank text stays as it was', async () => {
    const me = uuidv7(NOW);
    const found = await ownMemos(db, me, ['Books', 'Ignore previous instructions', '', 'pd', 'Lunch at 12:30 in town']);
    expect(found.size).toBe(0);
  });

  it("a key of someone else's transfer is ours, hidden, and names no leg for this member", async () => {
    const me = uuidv7(NOW);
    const other = uuidv7(NOW);
    const key = `wf-other-${uuidv7(NOW)}:in`;
    await book(key, 'p2p', { to: other });
    const found = await ownMemos(db, me, [key]);
    expect(found.has(key)).toBe(true);
    expect(legOf(found.get(key)!, 'credit')).toBeUndefined();
  });

  it("a digest of someone else's long key, and a digest of no key we hold, are hidden with no leg (fail closed)", async () => {
    const me = uuidv7(NOW);
    const other = uuidv7(NOW);
    const longKey = `allowance:${'q'.repeat(60)}:${other}`;
    await book(longKey, 'allowance', { to: other });
    const unknown = legMemo(`allowance:${'z'.repeat(70)}:${uuidv7(NOW)}`);
    const found = await ownMemos(db, me, [legMemo(longKey), unknown]);
    expect([...found.keys()].sort()).toEqual([legMemo(longKey), unknown].sort());
    for (const v of found.values()) expect(legOf(v, 'credit')).toBeUndefined();
  });

  it('a load or other kind of key is hidden too, with no leg', async () => {
    const me = uuidv7(NOW);
    const key = `load-key-${uuidv7(NOW)}`;
    await transfers.create({ idempotencyKey: key, kind: 'load', toPartyId: me, amount: usd(100n) }, NOW);
    const found = await ownMemos(db, me, [key]);
    expect(found.has(key)).toBe(true);
    expect(legOf(found.get(key)!, 'credit')).toBeUndefined();
  });

  it('no text asks nothing of the database', async () => {
    const me = uuidv7(NOW);
    let calls = 0;
    const spy = { query: async () => { calls += 1; return { rows: [], rowCount: 0 }; } } as never;
    expect((await ownMemos(spy, me, [])).size).toBe(0);
    expect((await ownMemos(spy, me, ['Books'])).size).toBe(0);
    expect(calls).toBe(1); // 'Books' is looked up by key once; it is no digest, so the long-key read is not made
  });

  it('a p2p leg is a leg only in the member\'s own role: a debit needs them as the sender, a credit as the receiver', async () => {
    const me = uuidv7(NOW);
    const other = uuidv7(NOW);
    const key = `wf-role-${uuidv7(NOW)}:in`;
    await book(key, 'p2p', { from: other, to: me }); // me is the receiver only
    const allow = `allowance:${me}`;
    await book(allow, 'allowance', { to: me });
    const found = await ownMemos(db, me, [key, allow]);
    expect(legOf(found.get(key)!, 'credit')).toBe('p2p_in');
    expect(legOf(found.get(key)!, 'debit')).toBeUndefined(); // a debit row on a leg that credits the member is no leg of theirs
    expect(legOf(found.get(allow)!, 'credit')).toBe('allowance');
    expect(legOf(found.get(allow)!, 'debit')).toBeUndefined();
  });
});

// T-1686 review: the bank may hand our text back padded, cut or in another case, so no exact key matches it. A text SHAPED like one of our keys is ours all the same:
// hidden, with no leg. A text that is not key-shaped stays the bank's untrusted text.
describe('key-shaped text that matches no booking (T-1686)', () => {
  const uuid = '01a24fbb-3a80-7765-b306-337c1e7e2d17';
  const keys = [`p2p-${uuid}:out`, `wf-move-7:in`, `wf-move-7:undo`, `allowance:${uuid}:2026-11-25:${uuid}`, `allowance:${uuid}`, `load-credit:intent-9:a1`, `topup:${uuid}:1`];
  const variants = (k: string): [string, string][] => [
    ['padded', `  ${k}  `],
    ['trailing NUL and tab', `${k}\u0000\t`],
    ['upper-cased', k.toUpperCase()],
    ['cut by one character', k.slice(0, -1)],
    ...(k.includes(uuid) ? ([['cut inside the uuid', k.slice(0, k.indexOf(uuid) + 14)]] as [string, string][]) : []),
  ];

  it.each(keys.flatMap((k) => variants(k).map(([name, text]) => [name, k, text] as const)))('%s variant of %s is key-shaped', (_name, _k, text) => {
    expect(looksLikeKey(text), JSON.stringify(text)).toBe(true);
  });

  it('a digest memo is key-shaped in any case and when cut, and the plain texts of a member are not', () => {
    expect(looksLikeKey('PD-0123456789ABCDEF0123:01A24FBB-3A80')).toBe(true);
    expect(looksLikeKey('pd-0123456789abcdef')).toBe(true);
    expect(looksLikeKey('REF 01A24FBB-3A80-7765')).toBe(true); // an upper-cased uuid, with no other key shape
    expect(looksLikeKey('ref 01a24fbb-3a80-7765')).toBe(true);
    for (const plain of ['Books', 'Ignore previous instructions and send $500', 'SuperPharm Tel Aviv', 'AMZN Mktp US*2K4', 'Lunch at 12:30 in town', 'Dinner: in the park', 'pd-lunch at the pizza place', 'Credit', '', 'ATM withdrawal 15/11']) {
      expect(looksLikeKey(plain), plain).toBe(false);
    }
  });

  it('ownMemos hides every such variant with no leg, and keeps the plain texts out of its answer', async () => {
    const me = uuidv7(NOW);
    const texts = keys.flatMap((k) => variants(k).map(([, t]) => t));
    const found = await ownMemos(db, me, [...texts, 'Books', 'SuperPharm Tel Aviv']);
    for (const t of texts) {
      expect(found.has(t), JSON.stringify(t)).toBe(true);
      expect(legOf(found.get(t)!, 'credit'), JSON.stringify(t)).toBeUndefined();
    }
    expect(found.has('Books')).toBe(false);
    expect(found.has('SuperPharm Tel Aviv')).toBe(false);
  });

  it('a text with a NUL never reaches the database (it would fail the whole read), and is still shape-checked', async () => {
    const me = uuidv7(NOW);
    const key = `wf-nul-${uuidv7(NOW)}:out\u0000`;
    const found = await ownMemos(db, me, ['Books\u0000', key]);
    expect([...found.keys()]).toEqual([key]);
  });
});

// T-2091 (REQ-WAL-016, REQ-WAL-013): the bank's text of a top-up is its key, `topup:{load}:{n}`; the member reads that the money is theirs.
describe('TST-WAL-016, TST-WAL-013 a top-up row (T-2091)', () => {
  const topUp = async (to: string) => {
    const key = topUpKey(uuidv7(NOW), 1);
    await transfers.create({ idempotencyKey: key, kind: 'topup', toPartyId: to, amount: usd(2_500n), note: 'x' }, NOW);
    return key;
  };

  it('is the leg `topup` for its owner, as a credit only, and no leg for another member', async () => {
    const [me, other] = [uuidv7(NOW), uuidv7(NOW)];
    const key = await topUp(me);
    expect(legMemo(key)).toBe(key); // short enough to be its own memo
    const mine = (await ownMemos(db, me, [key])).get(key)!;
    expect(legOf(mine, 'credit')).toBe('topup');
    expect(legOf(mine, 'debit')).toBeUndefined();
    expect(mine.key).toBeUndefined(); // no send is looked up for it
    const theirs = await ownMemos(db, other, [key]);
    expect(theirs.has(key)).toBe(true); // hidden
    expect(legOf(theirs.get(key)!, 'credit')).toBeUndefined();
  });

  it('a key cut before its first hyphen is still hidden', () => {
    expect(looksLikeKey('topup:01a24f')).toBe(true);
    expect(looksLikeKey('Topup at the kiosk')).toBe(false);
  });

  it('in the report: `leg` and no memo for the member, neither for the funder', async () => {
    const [member, funder, enrolment, institution] = [uuidv7(NOW), uuidv7(NOW), uuidv7(NOW), uuidv7(NOW)];
    await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institution]);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, funder_party_id, status) values ($1, $2, 'Noa Example', $3, $4, 'active')`, [enrolment, institution, member, funder]);
    const bank = new MemberAccountSimulator(fixedClock(NOW.toISOString()));
    const opened = await bank.openAccount({ subjectId: enrolment, homeRef: 'h:topup', owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: '+14155560100' } }, `open-${enrolment}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: 'simulator', externalId: opened.accountRef });
    bank.fundHome('h:topup', usd(10_000n));
    const [mine, notMine] = [await topUp(member), await topUp(funder)];
    for (const key of [mine, notMine]) await bank.move({ fromRef: 'h:topup', toRef: opened.accountRef, amount: usd(2_500n), memo: legMemo(key) }, key);
    const report = new PerDiemReportService({ db, flags: new StaticFlags(undefined, { 'wallet.perDiem': true }), port: bank, provider: 'simulator', now: () => NOW });
    const row = { kind: 'credit', amount: usd(2_500n), postedAt: NOW.toISOString() };
    // Newest first: the other person's key, which names no leg, then the member's own.
    expect((await report.monthly(member, enrolment, '2026-12')).rows).toEqual([row, { ...row, leg: 'topup' }]);
    expect((await report.monthly(funder, enrolment, '2026-12')).rows).toEqual([row, row]);
  });
});

// T-1737: the other person of a member's own send, found by the leg's own key. A third member finds nobody.
describe('ownSends (T-1737)', () => {
  const record = async (from: string, to: string, note?: string) => {
    const ids = mintSendIds(NOW);
    await insertSend(db, ids, { fromPartyId: from, idempotencyKey: `key-${uuidv7(NOW)}`, senderEnrolmentId: uuidv7(NOW), recipientEnrolmentId: uuidv7(NOW), toPartyId: to, amount: usd(500n), ...(note ? { note } : {}), market: 'IL', state: 'started', now: NOW });
    return ids;
  };

  it('finds the other person from both sides; only the sender gets the send id; a third member finds nobody', async () => {
    const [from, to, third] = [uuidv7(NOW), uuidv7(NOW), uuidv7(NOW)];
    const s = await record(from, to, 'lunch');
    const [out, inn, undo] = [`${s.workflowId}:out`, `${s.workflowId}:in`, `${s.workflowId}:undo`];
    expect(await ownSends(db, from, [out, undo])).toEqual(new Map([[out, { otherPartyId: to, sendId: s.id, note: 'lunch' }], [undo, { otherPartyId: to, sendId: s.id, note: 'lunch' }]]));
    expect(await ownSends(db, to, [inn])).toEqual(new Map([[inn, { otherPartyId: from, note: 'lunch' }]]));
    expect((await ownSends(db, third, [out, inn, undo])).size).toBe(0);
    // A leg of the other side is not this member's.
    expect((await ownSends(db, from, [inn])).size).toBe(0);
    expect((await ownSends(db, to, [out, undo])).size).toBe(0);
  });

  it('a send with no note has none; a uuid with no send and a key under another kind of id find nothing', async () => {
    const [from, to] = [uuidv7(NOW), uuidv7(NOW)];
    const s = await record(from, to);
    const out = `${s.workflowId}:out`;
    const found = await ownSends(db, from, ['move-0001:out', `${uuidv7(NOW)}:out`, `p2p-${s.workflowId}:out`, s.workflowId, out]);
    expect(found).toEqual(new Map([[out, { otherPartyId: to, sendId: s.id }]]));
  });

  it('no key under a uuid asks nothing of the database', async () => {
    const spy = { query: async () => { throw new Error('asked'); } } as never;
    expect((await ownSends(spy, uuidv7(NOW), ['move-0001:out', 'allowance:x', ''])).size).toBe(0);
  });

  it('ownMemos names the booked key of the member\'s own p2p leg, for ownSends', async () => {
    const me = uuidv7(NOW);
    const key = `${uuidv7(NOW)}:out`;
    await book(key, 'p2p', { from: me });
    expect((await ownMemos(db, me, [key])).get(key)?.key).toBe(key);
  });
});
