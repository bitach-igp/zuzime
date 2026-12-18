// TST-WAL-008 T-1686 (REQ-WAL-008, REQ-WAL-009): which rows of a per-diem report are OUR OWN legs. A leg's bank text is the leg's workflow key (or its
// digest, `legMemo`), so a row whose text is one is never shown as text; the member sees what our booking says (the leg's kind) instead. The bank text is
// used only to find the booking. Over PGlite, with the real TransferService.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { legMemo } from './per-diem-leg.ts';
import { legOf, ownMemos } from './per-diem-row-legs.ts';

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
    const found = await ownMemos(db, me, ['Books', 'Ignore previous instructions', '', 'pd', 'wf-no-such-key:out']);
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
});
