// The three load case openers share one reopen statement (T-0765, TST-WAL-003). For each kind: opening twice leaves one row; a resolved
// or dismissed case reopens with the earlier decision kept under `payload.reopened`; an `investigating` one is left alone; the payload
// holds ids and amounts only. Driven directly over PGlite; the end-to-end paths stay in loads.test.ts.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import type { Transfer } from '../transfers/service.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { creditCase, creditCaseKey, livePaymentIds, openCreditCase, openPaidAfterExpiryCase, openPaidAfterFailureCase, openPaidTwiceCase, openReturnedCase, openUnknownLoadCase, reopenableCase, type ReopenableCase, paidAfterExpiryKey, paidAfterFailureKey, paidTwiceKey, returnedCaseKey, unknownLoadKey, unknownLoadOpen } from './load-cases.ts';

let db: TestDatabase;
const NOW = new Date('2026-11-02T09:00:00Z');
const LATER = new Date('2026-11-03T09:00:00Z');

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.close();
});

const transferOf = (): Transfer => ({ id: uuidv7(NOW), amount: money(10000n, 'USD'), toPartyId: uuidv7(NOW), state: 'pending_hold' }) as unknown as Transfer;

interface Kind {
  name: string;
  kind: string;
  key: (id: string) => string;
  open: (t: Transfer, now: Date, loadId?: string) => Promise<boolean | void>;
}
const KINDS: Kind[] = [
  { name: 'load_credit_refused', kind: 'load_credit_refused', key: creditCaseKey, open: (t, now, loadId = 'ld_1') => openCreditCase(db, t, loadId, 'NO_ACCOUNT', 1, now) },
  { name: 'load_returned_after_release', kind: 'load_returned_after_release', key: returnedCaseKey, open: (t, now, loadId = 'ld_1') => openReturnedCase(db, t, loadId, 'RETURNED', 'after_release', now) },
  { name: 'load_unknown', kind: 'load_unknown', key: unknownLoadKey, open: (t, now, loadId = 'ld_1') => openUnknownLoadCase(db, t, loadId, now) },
];

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** The first phone-like digit run (10 or more digits, an optional leading +) left in `text` once the uuids it legitimately carries are removed: a uuid's last segment can hold 10+ decimal digits by chance, so it must not count. */
const phoneLike = (text: string): string | undefined => text.replace(UUID, '').match(/\+?\d{10,}/)?.[0];

const rowOf = async (key: string) => (await db.query<{ kind: string; severity: string; status: string; payload: Record<string, unknown> }>(`select kind, severity, status, payload from ops.case where dedupe_key = $1`, [key])).rows;

describe.each(KINDS)('$name case (T-0765, TST-WAL-003)', (k) => {
  it('opens once: a second open leaves one row', async () => {
    const t = transferOf();
    await k.open(t, NOW);
    await k.open(t, LATER);
    const rows = await rowOf(k.key(t.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe(k.kind);
    expect(rows[0]!.severity).toBe('high');
    expect(rows[0]!.status).toBe('open');
  });

  it.each(['resolved', 'dismissed'])('reopens a %s case and keeps the earlier decision under payload.reopened', async (status) => {
    const t = transferOf();
    await k.open(t, NOW);
    await db.query(`update ops.case set status = $2, resolution = 'paid by hand', resolved_at = $3 where dedupe_key = $1`, [k.key(t.id), status, NOW]);
    await k.open(t, LATER);
    const [row] = await rowOf(k.key(t.id));
    expect(row!.status).toBe('open');
    const reopened = row!.payload.reopened as { at: string; was: string; resolution: string };
    expect(reopened.was).toBe(status);
    expect(reopened.resolution).toBe('paid by hand');
    expect(new Date(reopened.at).toISOString()).toBe(LATER.toISOString());
    const cleared = (await db.query<{ resolved_at: Date | null; resolution: string | null }>(`select resolved_at, resolution from ops.case where dedupe_key = $1`, [k.key(t.id)])).rows[0]!;
    expect(cleared).toEqual({ resolved_at: null, resolution: null });
  });

  it('leaves an investigating case alone', async () => {
    const t = transferOf();
    await k.open(t, NOW);
    await db.query(`update ops.case set status = 'investigating' where dedupe_key = $1`, [k.key(t.id)]);
    await k.open(t, LATER);
    const [row] = await rowOf(k.key(t.id));
    expect(row!.status).toBe('investigating');
    expect(row!.payload.reopened).toBeUndefined();
  });

  it('carries ids and amounts only: no @, no phone digits', async () => {
    const t = transferOf();
    await k.open(t, NOW);
    const text = JSON.stringify((await rowOf(k.key(t.id)))[0]!.payload);
    expect(text).not.toContain('@');
    expect(phoneLike(text)).toBeUndefined();
    expect(text).toContain(t.id);
    expect(text).toContain('10000');
  });

  it('the phone check ignores a uuid with a long digit run but still flags a real number in the payload', async () => {
    const longRun = '01900000-0000-7000-8000-222222222222';
    const quiet = { ...transferOf(), id: longRun, toPartyId: longRun } as Transfer;
    await k.open(quiet, NOW);
    const quietText = JSON.stringify((await rowOf(k.key(longRun)))[0]!.payload);
    expect(quietText).toContain('222222222222');
    expect(phoneLike(quietText)).toBeUndefined();
    for (const number of ['+972501234567', '0501234567']) {
      const leaky = transferOf();
      await k.open(leaky, NOW, number);
      const text = JSON.stringify((await rowOf(k.key(leaky.id)))[0]!.payload);
      expect(text).toContain(number);
      expect(phoneLike(text)).toBe(number);
    }
  });
});

describe('the shared reopen helper and the readers (T-0765)', () => {
  it('reopenableCase answers true for an insert and a reopen, false when left alone', async () => {
    const key = `load-test:${uuidv7(NOW)}`;
    const args: ReopenableCase = { kind: 'load_unknown', dedupeKey: key, severity: 'high', payload: { transferId: 'x' }, now: NOW };
    expect(await reopenableCase(db, args)).toBe(true);
    expect(await reopenableCase(db, args)).toBe(false);
    await db.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [key]);
    expect(await reopenableCase(db, { ...args, now: LATER })).toBe(true);
  });

  it('openCreditCase answers true when it opened or reopened (the service counts the refusal on it)', async () => {
    const t = transferOf();
    expect(await openCreditCase(db, t, 'ld_1', 'REFUSED', 1, NOW)).toBe(true);
    expect(await openCreditCase(db, t, 'ld_1', 'REFUSED', 2, LATER)).toBe(false);
  });

  it('creditCase reads open and attempt; unknownLoadOpen is true only while open or investigating', async () => {
    const t = transferOf();
    expect(await creditCase(db, t.id)).toEqual({ open: false, attempt: 0 });
    await openCreditCase(db, t, 'ld_1', 'REFUSED', 3, NOW);
    expect(await creditCase(db, t.id)).toEqual({ open: true, attempt: 3 });
    expect(await unknownLoadOpen(db, t.id)).toBe(false);
    await openUnknownLoadCase(db, t, 'ld_1', NOW);
    expect(await unknownLoadOpen(db, t.id)).toBe(true);
    await db.query(`update ops.case set status = 'dismissed' where dedupe_key = $1`, [unknownLoadKey(t.id)]);
    expect(await unknownLoadOpen(db, t.id)).toBe(false);
  });

  it('unknownLoadOpen counts an investigating case as open (people have it, nobody has decided)', async () => {
    const t = transferOf();
    await openUnknownLoadCase(db, t, 'ld_1', NOW);
    await db.query(`update ops.case set status = 'investigating' where dedupe_key = $1`, [unknownLoadKey(t.id)]);
    expect(await unknownLoadOpen(db, t.id)).toBe(true);
    await db.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [unknownLoadKey(t.id)]);
    expect(await unknownLoadOpen(db, t.id)).toBe(false);
  });

  it('creditCase reads an investigating case as open, and a row with no payload.attempt as attempt 1', async () => {
    const t = transferOf();
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'load_credit_refused', $2, 'high', 'investigating', '{}'::jsonb, $3)`, [uuidv7(NOW), creditCaseKey(t.id), NOW]);
    expect(await creditCase(db, t.id)).toEqual({ open: true, attempt: 1 });
    await db.query(`update ops.case set status = 'resolved' where dedupe_key = $1`, [creditCaseKey(t.id)]);
    expect(await creditCase(db, t.id)).toEqual({ open: false, attempt: 1 });
  });
});

// The three dedupe-key prefixes are stored data: an open case, a reopen and the sweeps read the case by this exact string, so a renamed
// prefix would strand every case already in ops.case. Pinned as literals, not through the helpers.
describe('the literal case keys (T-0765 review)', () => {
  it('are load-unknown:, load-credit: and load-returned: followed by the transfer id', () => {
    expect(unknownLoadKey('x')).toBe('load-unknown:x');
    expect(creditCaseKey('x')).toBe('load-credit:x');
    expect(returnedCaseKey('x')).toBe('load-returned:x');
  });

  it.each([
    ['load_credit_refused', 'load-credit:', (t: Transfer) => openCreditCase(db, t, 'ld_1', 'NO_ACCOUNT', 1, NOW)],
    ['load_returned_after_release', 'load-returned:', (t: Transfer) => openReturnedCase(db, t, 'ld_1', 'RETURNED', 'after_release', NOW)],
    ['load_unknown', 'load-unknown:', (t: Transfer) => openUnknownLoadCase(db, t, 'ld_1', NOW)],
  ] as const)('%s is stored under %s{transferId}', async (kind, prefix, open) => {
    const t = transferOf();
    await open(t);
    const rows = (await db.query<{ kind: string }>(`select kind from ops.case where dedupe_key = $1`, [`${prefix}${t.id}`])).rows;
    expect(rows).toEqual([{ kind }]);
  });
});

// T-1467: a second payment on one page. One row per transfer, ids unioned in one statement, never a read first.
const idsOf = (row: { payload: Record<string, unknown> }) => row.payload.paymentIds as string[];
const decide = (key: string, status: string) => db.query(`update ops.case set status = $2, resolution = 'by hand', resolved_at = $3 where dedupe_key = $1`, [key, status, NOW]);

describe('load_paid_twice (T-1467, TST-WAL-003)', () => {
  it('K1: one row, reopened only on a new id, an investigating row keeps its assignee', async () => {
    const t = transferOf();
    const key = paidTwiceKey(t.id);
    await openPaidTwiceCase(db, t, 'ld_1', ['a', 'b'], NOW);
    await openPaidTwiceCase(db, t, 'ld_1', ['b', 'a'], LATER);
    expect(await rowOf(key)).toHaveLength(1);
    expect((await rowOf(key))[0]).toMatchObject({ kind: 'load_paid_twice', severity: 'high', status: 'open' });
    await decide(key, 'resolved');
    await openPaidTwiceCase(db, t, 'ld_1', ['a', 'b'], LATER);
    expect((await rowOf(key))[0]!.status).toBe('resolved');
    await openPaidTwiceCase(db, t, 'ld_1', ['a', 'b', 'c'], LATER);
    const [row] = await rowOf(key);
    expect(row!.status).toBe('open');
    expect(idsOf(row!)).toEqual(['a', 'b', 'c']);
    expect(row!.payload.reopened).toMatchObject({ was: 'resolved', resolution: 'by hand' });
    expect(BigInt((row!.payload.amount as { minor: string }).minor)).toBe(10_000n);
    await db.query(`update ops.case set status = 'investigating', assigned_to = $2 where dedupe_key = $1`, [key, uuidv7(NOW)]);
    const before = (await db.query<{ assigned_to: string }>(`select assigned_to from ops.case where dedupe_key = $1`, [key])).rows[0]!.assigned_to;
    await openPaidTwiceCase(db, t, 'ld_1', ['a', 'd'], LATER);
    const after = (await db.query<{ status: string; assigned_to: string }>(`select status, assigned_to from ops.case where dedupe_key = $1`, [key])).rows[0]!;
    expect(after).toEqual({ status: 'investigating', assigned_to: before });
    expect(idsOf((await rowOf(key))[0]!)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('K2: load_paid_after_expiry reopens on a new id, not on a repeat; no ids behaves as T-1460', async () => {
    const t = transferOf();
    const key = paidAfterExpiryKey(t.id);
    await openPaidAfterExpiryCase(db, t, 'ld_1', 'succeeded', NOW, ['a']);
    await decide(key, 'resolved');
    await openPaidAfterExpiryCase(db, t, 'ld_1', 'succeeded', LATER, ['a']);
    expect((await rowOf(key))[0]!.status).toBe('resolved');
    await openPaidAfterExpiryCase(db, t, 'ld_1', 'succeeded', LATER, ['a', 'b']);
    expect((await rowOf(key))[0]).toMatchObject({ status: 'open' });
    expect(idsOf((await rowOf(key))[0]!)).toEqual(['a', 'b']);
    // The five-argument form (raceLost): same status, no ids, stays decided; a changed status reopens.
    await decide(key, 'resolved');
    await openPaidAfterExpiryCase(db, t, 'ld_1', 'succeeded', LATER);
    expect((await rowOf(key))[0]!.status).toBe('resolved');
    await openPaidAfterExpiryCase(db, t, 'ld_1', 'on_hold', LATER);
    expect((await rowOf(key))[0]).toMatchObject({ status: 'open' });
    expect(idsOf((await rowOf(key))[0]!)).toEqual(['a', 'b']);
  });

  it('K2: a payload with no paymentIds reopens once and then holds the ids', async () => {
    const t = transferOf();
    const key = paidAfterExpiryKey(t.id);
    await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, 'load_paid_after_expiry', $2, 'high', 'resolved', '{"vendorStatus":"succeeded"}'::jsonb, $3)`, [uuidv7(NOW), key, NOW]);
    await openPaidAfterExpiryCase(db, t, 'ld_1', 'succeeded', LATER, ['a']);
    expect((await rowOf(key))[0]).toMatchObject({ status: 'open' });
    expect(idsOf((await rowOf(key))[0]!)).toEqual(['a']);
    await decide(key, 'resolved');
    await openPaidAfterExpiryCase(db, t, 'ld_1', 'succeeded', LATER, ['a']);
    expect((await rowOf(key))[0]!.status).toBe('resolved');
  });

  it('K2: an open case takes the new vendor status along with the new ids', async () => {
    const t = transferOf();
    await openPaidAfterExpiryCase(db, t, 'ld_1', 'on_hold', NOW, ['a']);
    await openPaidAfterExpiryCase(db, t, 'ld_1', 'succeeded', LATER, ['a', 'b']);
    expect((await rowOf(paidAfterExpiryKey(t.id)))[0]!.payload.vendorStatus).toBe('succeeded');
  });

  it('K3: livePaymentIds reads the field and refuses a part it cannot read', () => {
    const load = (metadata?: Record<string, string>) => ({ loadId: 'x', method: 'hosted', status: 'succeeded', amount: money(1n, 'USD'), ...(metadata ? { metadata } : {}) }) as never;
    expect(livePaymentIds(load())).toEqual([]);
    expect(livePaymentIds(load({ livePaymentIds: '' }))).toEqual([]);
    expect(livePaymentIds(load({ livePaymentIds: 'x:1:a,x:1:b' }))).toEqual(['x:1:a', 'x:1:b']);
    expect(() => livePaymentIds(load({ livePaymentIds: 'x:1:a,bad id' }))).toThrow(expect.objectContaining({ code: 'PROVIDER_UNAVAILABLE' }));
    expect(paidTwiceKey('x')).toBe('load-paid-twice:x');
  });

  it('K4: an open row that appeared since the event began takes its ids; each opener is one insert-on-conflict statement', async () => {
    for (const [kind, key, open] of [
      ['load_paid_twice', paidTwiceKey, (t: Transfer, ids: string[]) => openPaidTwiceCase(db, t, 'ld_1', ids, LATER)],
      ['load_paid_after_expiry', paidAfterExpiryKey, (t: Transfer, ids: string[]) => openPaidAfterExpiryCase(db, t, 'ld_1', 'succeeded', LATER, ids)],
    ] as const) {
      const t = transferOf();
      await db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, $3, 'high', 'open', '{"paymentIds":["a","b"],"vendorStatus":"succeeded"}'::jsonb, $4)`, [uuidv7(NOW), kind, key(t.id), NOW]);
      const spy = vi.spyOn(db, 'query');
      await open(t, ['a', 'b', 'c']);
      const sent = spy.mock.calls.map((c) => String(c[0]));
      spy.mockRestore();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(/^\s*insert into ops\.case[\s\S]*on conflict \(dedupe_key\) do update/);
      const rows = await rowOf(key(t.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe('open');
      expect(idsOf(rows[0]!)).toEqual(['a', 'b', 'c']);
    }
  });

  it('K5: the key is one per transfer and the opener is one insert-on-conflict statement', async () => {
    expect(paidAfterFailureKey('x')).toBe('load-paid-after-failure:x');
    const t = { ...transferOf(), failureCode: 'VENDOR_FAILED' } as Transfer;
    const spy = vi.spyOn(db, 'query');
    await openPaidAfterFailureCase(db, t, 'ld_1', 'succeeded', ['a'], NOW);
    const sent = spy.mock.calls.map((c) => String(c[0]));
    spy.mockRestore();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^\s*insert into ops\.case[\s\S]*on conflict \(dedupe_key\) do update/);
    const rows = await rowOf(paidAfterFailureKey(t.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'load_paid_after_failure', severity: 'high', status: 'open', payload: { failureCode: 'VENDOR_FAILED', vendorStatus: 'succeeded', paymentIds: ['a'] } });
  });
});
