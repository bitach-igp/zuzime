// T-0205: transfer state machine + transactional outbox. Also exercises THR-04 (double submit
// never creates two transfers) at the service layer; the HTTP layer is TST-PAY-005.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { isPgError } from '../db.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { AccountService } from '../ledger/accounts.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { enqueue, OutboxPublisher, type OutboxMessage } from './outbox.ts';
import { TransferService } from './service.ts';
import { next, TERMINAL_STATES, type TransferEvent, type TransferState } from './state-machine.ts';
import { seedTransfer } from '../test-seed.ts';

let db: TestDatabase;
let transfers: TransferService;
const now = new Date('2026-11-01T10:00:00Z');

beforeAll(async () => {
  db = await createTestDatabase();
  transfers = new TransferService(db);
}, 60_000);
afterAll(async () => db.close());

describe('state machine', () => {
  const states: TransferState[] = ['created', 'submitted', 'pending', 'pending_hold', 'settled', 'failed', 'reversed', 'cancelled'];
  const events: TransferEvent[] = ['submit', 'hold', 'release_hold', 'cancel', 'settle', 'fail', 'reverse'];
  // The 12 legal pairs, written out independently of the code's map from the state-machine.ts header plus the production
  // callers of apply: submit/settle/fail (loads, p2p, payouts, fx, closure), hold/release_hold (loads, p2p/holds, p2p/send,
  // payouts), cancel from pending_hold (p2p/holds, payouts), reverse (settled). created->cancel is justified by REQ-PAY-003
  // and the existing cancel test; created->fail and pending_hold->fail are used by the senders' failure paths. The header
  // itself does not list those three.
  const LEGAL: Record<string, TransferState> = {
    'created submit': 'submitted', 'created cancel': 'cancelled', 'created fail': 'failed',
    'submitted hold': 'pending_hold', 'submitted settle': 'settled', 'submitted fail': 'failed',
    'pending settle': 'settled', 'pending fail': 'failed',
    'pending_hold release_hold': 'pending', 'pending_hold cancel': 'cancelled', 'pending_hold fail': 'failed',
    'settled reverse': 'reversed',
  };

  it('follows SEQ-06 and refuses every other transition', () => {
    expect(Object.keys(LEGAL).length).toBe(12);
    for (const s of states) for (const e of events) {
      const to = LEGAL[`${s} ${e}`];
      if (to) expect(next(s, e), `${s} ${e}`).toBe(to);
      else expect(() => next(s, e), `${s} ${e}`).toThrow(/Cannot/);
    }
    // terminal states refuse everything except settled + reverse
    for (const s of TERMINAL_STATES) for (const e of events) if (!(s === 'settled' && e === 'reverse')) expect(() => next(s, e), `${s} ${e}`).toThrow(/Cannot/);
    expect(() => next('settled', 'settle')).toThrow(/Cannot settle/);
  });

  it('TransferService.apply, the live path, takes every legal (state, event) pair and refuses every other with IDEMPOTENCY_CONFLICT, leaving the row, history and outbox untouched (T-0784)', async () => {
    const t = new Date('2026-11-02T10:00:00Z');
    for (const s of states) for (const e of events) {
      const id = uuidv7(t);
      await seedTransfer(db, { id, kind: 'load', state: s, market: 'IL', at: t });
      const outbox = async () => (await db.query<{ n: number }>(`select count(*)::int as n from ops.outbox where aggregate_id = $1`, [id])).rows[0]!.n;
      const events0 = async () => (await db.query<{ n: number }>('select count(*)::int as n from ops.transfer_event where transfer_id = $1', [id])).rows[0]!.n;
      const to = LEGAL[`${s} ${e}`];
      if (to) {
        const out = await transfers.apply(id, e, t, e === 'hold' ? { holdReleasesAt: new Date(t.getTime() + 7_200_000) } : {});
        expect(out.state, `${s} ${e}`).toBe(to);
        expect(await events0(), `${s} ${e} history`).toBe(1);
        expect((await db.query<{ from_state: string; to_state: string }>('select from_state, to_state from ops.transfer_event where transfer_id = $1', [id])).rows, `${s} ${e} history states`).toEqual([{ from_state: s, to_state: to }]);
        expect((await db.query<{ type: string }>('select type from ops.outbox where aggregate_id = $1', [id])).rows, `${s} ${e} outbox type`).toEqual([{ type: `transfer.${to}` }]);
        expect(await outbox(), `${s} ${e} outbox`).toBe(1);
      } else {
        await expect(transfers.apply(id, e, t), `${s} ${e}`).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
        expect((await transfers.get(id))!.state, `${s} ${e} unchanged`).toBe(s);
        expect(await events0(), `${s} ${e} history`).toBe(0);
        expect(await outbox(), `${s} ${e} outbox`).toBe(0);
      }
    }
  });

  it('state-machine.ts exports no canTransition predicate: next() is the one gate (T-0784)', () => {
    expect(readFileSync(new URL('./state-machine.ts', import.meta.url), 'utf8')).not.toContain('canTransition');
  });
});

describe('TransferService', () => {
  it('getMany answers what get answers, in the order asked, skipping an unknown id, in one query (cleanup)', async () => {
    const a = await transfers.create({ idempotencyKey: `many-a-${uuidv7()}`, kind: 'load', toPartyId: uuidv7(), amount: money(100n, 'ILS') }, now);
    const b = await transfers.create({ idempotencyKey: `many-b-${uuidv7()}`, kind: 'payout', fromPartyId: uuidv7(), amount: money(250n, 'USD') }, now);
    await transfers.apply(b.id, 'submit', now);
    const c = await transfers.create({ idempotencyKey: `many-c-${uuidv7()}`, kind: 'load', toPartyId: uuidv7(), amount: money(300n, 'ILS') }, now);
    const ids = [c.id, uuidv7(), a.id, b.id];
    const spy = vi.spyOn(db, 'query');
    const many = await transfers.getMany(ids);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(many).toEqual([(await transfers.get(c.id))!, (await transfers.get(a.id))!, (await transfers.get(b.id))!]);
    expect(await transfers.getMany([])).toEqual([]);
  });

  it('stamps the market of the API that created it; the database refuses a transfer without one (T-0027)', async () => {
    const us = await new TransferService(db, 'US').create({ idempotencyKey: `us-${uuidv7()}`, kind: 'load', toPartyId: uuidv7(), amount: money(100n, 'USD') }, now);
    const il = await transfers.create({ idempotencyKey: `il-${uuidv7()}`, kind: 'load', toPartyId: uuidv7(), amount: money(100n, 'ILS') }, now);
    const r = await db.query<{ id: string; market: string }>('select id, market from ops.transfer where id = any($1)', [[us.id, il.id]]);
    expect(Object.fromEntries(r.rows.map((x) => [x.id, x.market]))).toEqual({ [us.id]: 'US', [il.id]: 'IL' });
    const err = await db
      .query(`insert into ops.transfer (id, idempotency_key, kind, to_party_id, amount_minor, currency, state) values ($1, $2, 'load', $3, 1, 'USD', 'created')`, [uuidv7(), `no-market-${uuidv7()}`, uuidv7()])
      .catch((e: unknown) => e);
    expect(isPgError(err, '23514')).toBe(true);
  });

  it('create is idempotent by key and a replay with a different amount returns the original (THR-04)', async () => {
    const key = `k-${uuidv7()}`;
    const a = await transfers.create({ idempotencyKey: key, kind: 'p2p', fromPartyId: uuidv7(), toPartyId: uuidv7(), amount: money(5_000n, 'ILS') }, now);
    const b = await transfers.create({ idempotencyKey: key, kind: 'p2p', fromPartyId: uuidv7(), toPartyId: uuidv7(), amount: money(9_999n, 'ILS') }, now);
    expect(b.id).toBe(a.id);
    expect(b.amount).toEqual(money(5_000n, 'ILS'));
    expect(a.state).toBe('created');
    const burst = await Promise.all(Array.from({ length: 4 }, () => transfers.create({ idempotencyKey: `burst-${key}`, kind: 'load', toPartyId: uuidv7(), amount: money(1n, 'USD') }, now)));
    expect(new Set(burst.map((t) => t.id)).size).toBe(1);
  });

  it('create runs `record` with the new id in the inserting transaction: a throw leaves no transfer, and a repeat records nothing (T-2026)', async () => {
    const input = { idempotencyKey: `rec-${uuidv7()}`, kind: 'payout' as const, fromPartyId: uuidv7(), amount: money(100n, 'ILS') };
    await expect(transfers.create(input, now, undefined, async () => { throw new Error('not recorded'); })).rejects.toThrow('not recorded');
    expect(await transfers.byKey(input.idempotencyKey)).toBeUndefined();
    const seen: string[] = [];
    const record = async (tx: Parameters<NonNullable<Parameters<TransferService['create']>[3]>>[0], id: string) => {
      expect((await tx.query('select 1 from ops.transfer where id = $1', [id])).rows).toHaveLength(1);
      seen.push(id);
    };
    const made = await transfers.create(input, now, undefined, record);
    expect((await transfers.create(input, now, undefined, record)).id).toBe(made.id);
    expect(seen).toEqual([made.id]);
  });

  it('every state change appends history and an outbox row in the same transaction', async () => {
    const t = await transfers.create({ idempotencyKey: `h-${uuidv7()}`, kind: 'p2p', fromPartyId: uuidv7(), toPartyId: uuidv7(), amount: money(60_000n, 'ILS') }, now);
    await transfers.apply(t.id, 'submit', now);
    const held = await transfers.apply(t.id, 'hold', now, { holdReleasesAt: new Date(now.getTime() + 2 * 3_600_000), reason: 'new counterparty over ₪500' });
    expect(held.state).toBe('pending_hold');
    expect(held.holdReleasesAt).toBe('2026-11-01T12:00:00.000Z');
    expect(await transfers.expiredHolds(new Date('2026-11-01T11:59:59Z'))).toEqual([]);
    expect((await transfers.expiredHolds(new Date('2026-11-01T12:00:00Z'))).map((x) => x.id)).toContain(t.id);
    await transfers.apply(t.id, 'release_hold', now);
    const settled = await transfers.apply(t.id, 'settle', now);
    expect(settled.state).toBe('settled');
    expect((await transfers.history(t.id)).map((h) => h.to)).toEqual(['created', 'submitted', 'pending_hold', 'pending', 'settled']);
    const outbox = await db.query<{ type: string }>(`select type from ops.outbox where aggregate = 'transfer' and aggregate_id = $1 order by id`, [t.id]);
    expect(outbox.rows.map((r) => r.type)).toEqual(['transfer.created', 'transfer.submitted', 'transfer.pending_hold', 'transfer.pending', 'transfer.settled']);
  });

  it('the outbox payload carries the journal and reversal journal ids when the transition has them, and not otherwise (T-1819)', async () => {
    const t = await transfers.create({ idempotencyKey: `ids-${uuidv7()}`, kind: 'payout', fromPartyId: uuidv7(), amount: money(100n, 'ILS') }, now);
    const ledger = new PostgresLedger(db);
    const accounts = new AccountService(db, ledger);
    const [a, b] = [await accounts.systemAccount('partner_settlement', 'ILS'), await accounts.systemAccount('suspense', 'ILS')];
    const journal = async (amountMinor: bigint) => (await ledger.post({ idempotencyKey: `ids-journal-${uuidv7()}`, kind: 'payout', postings: [{ accountId: a, currency: 'ILS', amountMinor }, { accountId: b, currency: 'ILS', amountMinor: -amountMinor }] })).id;
    const [journalId, reversalJournalId] = [await journal(100n), await journal(-100n)];
    await transfers.apply(t.id, 'submit', now, { journalId });
    await transfers.apply(t.id, 'fail', now, { failureCode: 'PAYOUT_FAILED', reversalJournalId });
    const plain = await transfers.create({ idempotencyKey: `no-ids-${uuidv7()}`, kind: 'payout', fromPartyId: uuidv7(), amount: money(100n, 'ILS') }, now);
    await transfers.apply(plain.id, 'submit', now);
    const payloads = async (id: string) => (await db.query<{ payload: Record<string, unknown> }>(`select payload from ops.outbox where aggregate_id = $1 and type <> 'transfer.created' order by id`, [id])).rows.map((r) => r.payload);
    const base = { kind: 'payout', amount: expect.anything() };
    expect(await payloads(t.id)).toEqual([{ ...base, from: 'created', journalId }, { ...base, from: 'submitted', failureCode: 'PAYOUT_FAILED', reversalJournalId }]);
    expect(await payloads(plain.id)).toEqual([{ ...base, from: 'created' }]);
  });

  it('an invalid transition rolls back everything: no row change, no history, no outbox', async () => {
    const t = await transfers.create({ idempotencyKey: `inv-${uuidv7()}`, kind: 'load', toPartyId: uuidv7(), amount: money(100n, 'USD') }, now);
    await expect(transfers.apply(t.id, 'settle', now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect((await transfers.get(t.id))!.state).toBe('created');
    expect((await transfers.history(t.id)).length).toBe(1);
    expect((await db.query(`select 1 from ops.outbox where aggregate_id = $1 and type = 'transfer.settled'`, [t.id])).rowCount).toBe(0);
  });

  it('cancel is only possible before submission or while on hold (REQ-PAY-003)', async () => {
    const t = await transfers.create({ idempotencyKey: `c-${uuidv7()}`, kind: 'p2p', fromPartyId: uuidv7(), toPartyId: uuidv7(), amount: money(10n, 'ILS') }, now);
    await transfers.apply(t.id, 'submit', now);
    await expect(transfers.apply(t.id, 'cancel', now)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await transfers.apply(t.id, 'hold', now, { holdReleasesAt: new Date(now.getTime() + 7_200_000) });
    expect((await transfers.apply(t.id, 'cancel', now, { reason: 'member cancelled' })).state).toBe('cancelled');
  });

  it('the publisher drains the outbox at least once and leaves failed rows for the next run', async () => {
    const t = await transfers.create({ idempotencyKey: `pub-${uuidv7()}`, kind: 'addon', fromPartyId: uuidv7(), amount: money(2_500n, 'USD') }, now);
    const seen: OutboxMessage[] = [];
    let failFirst = true;
    const publisher = new OutboxPublisher(db, {
      publish: async (m) => {
        if (failFirst && m.aggregateId === t.id) {
          failFirst = false;
          throw new Error('sink down');
        }
        seen.push(m);
      },
    });
    const first = await publisher.publishBatch(1000);
    expect(first.failed).toBe(1);
    const second = await publisher.publishBatch(1000);
    expect(second.failed).toBe(0);
    expect(seen.some((m) => m.aggregateId === t.id && m.type === 'transfer.created')).toBe(true);
    expect(seen.find((m) => m.aggregateId === t.id)!.payload).toMatchObject({ amount: { minor: '2500', currency: 'USD' } });
    expect(await publisher.backlog()).toBe(0);
  });

  it('the publisher drains in numeric id order, also when the ids gain a digit (T-1819)', async () => {
    const drained: string[] = [];
    const publisher = new OutboxPublisher(db, { publish: async (m) => void drained.push(m.type) });
    await publisher.publishBatch(1000);
    drained.length = 0;
    await db.query(`select setval(pg_get_serial_sequence('ops.outbox', 'id'), 999999998)`);
    await enqueue(db, 'test', uuidv7(), 'order.first', {});
    await enqueue(db, 'test', uuidv7(), 'order.second', {});
    await publisher.publishBatch();
    expect(drained).toEqual(['order.first', 'order.second']);
  });

  it('the app role can run the whole lifecycle (grants on ops.transfer / transfer_event / outbox)', async () => {
    await db.asRole('club_app', async (app) => {
      const svc = new TransferService({ query: app.query, transaction: db.transaction });
      const t = await svc.create({ idempotencyKey: `app-${uuidv7()}`, kind: 'load', toPartyId: uuidv7(), amount: money(1n, 'USD') }, now);
      expect((await svc.apply(t.id, 'submit', now)).state).toBe('submitted');
    });
  });

  it('expired holds are this market\'s only: each market\'s worker releases its own (T-0028)', async () => {
    const past = new Date(now.getTime() - 60_000);
    const [il, us] = [uuidv7(), uuidv7()];
    await seedTransfer(db, { id: il, kind: 'p2p', state: 'pending_hold', market: 'IL', at: past });
    await seedTransfer(db, { id: us, kind: 'p2p', state: 'pending_hold', market: 'US', at: past });
    const ilHolds = (await transfers.expiredHolds(now)).map((t) => t.id);
    const usHolds = (await new TransferService(db, 'US').expiredHolds(now)).map((t) => t.id);
    expect(ilHolds).toContain(il);
    expect(ilHolds).not.toContain(us);
    expect(usHolds).toEqual([us]);
  });

});

describe('TransferService.apply guard (T-1232)', () => {
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((r) => { open = r; });
    return { opened, open };
  };
  const ticks = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
  const fresh = async () => transfers.create({ idempotencyKey: `guard-${uuidv7()}`, kind: 'load', toPartyId: uuidv7(), amount: money(5n, 'USD') }, now);
  const counts = async (id: string) => {
    const e = await db.query<{ n: string }>('select count(*)::text as n from ops.transfer_event where transfer_id = $1', [id]);
    const o = await db.query<{ n: string }>(`select count(*)::text as n from ops.outbox where aggregate_id = $1`, [id]);
    return { events: e.rows[0]!.n, outbox: o.rows[0]!.n };
  };

  it('a guard that throws rolls everything back and reaches the caller with its code and extra', async () => {
    const t = await fresh();
    const before = { row: await transfers.get(t.id), ...(await counts(t.id)) };
    const err = await transfers.apply(t.id, 'submit', new Date(now.getTime() + 1000), { guard: async () => { throw new DomainError('IDEMPOTENCY_CONFLICT', 'nope', { x: 1 }); } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', extra: { x: 1 } });
    expect({ row: await transfers.get(t.id), ...(await counts(t.id)) }).toEqual(before);
    expect(before.row!.state).toBe('created');
  });

  it('a guard that passes leaves the same result as no guard, and sees the state before the event', async () => {
    const [a, b] = [await fresh(), await fresh()];
    const at = new Date(now.getTime() + 2000);
    const seen: string[] = [];
    const guarded = await transfers.apply(a.id, 'submit', at, { guard: async (_tx, current) => { seen.push(current.state); } });
    const plain = await transfers.apply(b.id, 'submit', at);
    expect(seen).toEqual(['created']);
    expect(guarded.state).toBe(plain.state);
    expect(guarded.updatedAt).toBe(plain.updatedAt);
    expect(await counts(a.id)).toEqual(await counts(b.id));
    expect((await transfers.history(a.id)).map((h) => h.to)).toEqual(['created', 'submitted']);
  });

  // PGlite has one connection and runs whole transactions one at a time, so the ordering tests here show the queue, not
  // `for update`: they would also pass with the guard ahead of the row lock, and the guarded-race count holds only because
  // transactions serialise. The real row lock and the unique-violation path of a true race need a real-Postgres check (a desktop follow-up).
  it('a guard holding the row serialises a second apply on it, which then sees the first one\'s state', async () => {
    const t = await fresh();
    const g = gate();
    let entered!: () => void;
    const inGuard = new Promise<void>((r) => { entered = r; });
    const first = transfers.apply(t.id, 'submit', new Date(now.getTime() + 3000), { guard: async () => { entered(); await g.opened; } });
    await inGuard;
    let secondDone = false;
    // settle is legal only from submitted: it succeeds only if it ran after the first.
    const second = transfers.apply(t.id, 'settle', new Date(now.getTime() + 4000)).then((r) => { secondDone = true; return r; });
    await ticks();
    expect(secondDone).toBe(false);
    g.open();
    await first;
    expect((await second).state).toBe('settled');
    const order = await db.query<{ to_state: string }>('select to_state from ops.transfer_event where transfer_id = $1 order by id', [t.id]);
    expect(order.rows.map((r) => r.to_state)).toEqual(['created', 'submitted', 'settled']);
  });
});

describe('create guard (T-1351)', () => {
  const input = (key: string) => ({ idempotencyKey: key, kind: 'refund' as const, amount: money(100n, 'USD') });
  const rows = async (key: string) => (await db.query<{ n: number }>('select count(*)::int as n from ops.transfer where idempotency_key = $1', [key])).rows[0]!.n;

  it('runs before the insert, and a throw writes nothing', async () => {
    const seen: number[] = [];
    await expect(transfers.create(input('guard-throws-1'), now, async (tx) => {
      seen.push((await tx.query<{ n: number }>('select count(*)::int as n from ops.transfer where idempotency_key = $1', ['guard-throws-1'])).rows[0]!.n);
      throw new Error('lost');
    })).rejects.toThrow('lost');
    expect(seen).toEqual([0]);
    expect(await rows('guard-throws-1')).toBe(0);
    expect(await db.query('select 1 from ops.transfer_event e join ops.transfer t on t.id = e.transfer_id where t.idempotency_key = $1', ['guard-throws-1']).then((r) => r.rows.length)).toBe(0);
  });

  it('a replayed key returns the existing transfer and skips the guard', async () => {
    const first = await transfers.create(input('guard-replay-1'), now, async () => undefined);
    const guard = vi.fn(async () => { throw new Error('must not run'); });
    const again = await transfers.create(input('guard-replay-1'), now, guard);
    expect(again.id).toBe(first.id);
    expect(guard).not.toHaveBeenCalled();
    expect(await rows('guard-replay-1')).toBe(1);
  });
});
