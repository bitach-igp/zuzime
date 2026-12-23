// T-1749 (REQ-PAY-003, REQ-WAL-008): a held payment is cancelled from its own row. The button is there only while the member can still take
// the payment back, a cancel is asked once in place, and one key goes with it until its answer is known. What became of the payment is what
// the server's rows say, never a guess from a refusal.
import { describe, expect, it } from 'vitest';
import { ApiError } from '@zuz/sdk';
import type { Transaction, Transfer } from '../../src/api.ts';
import { settled } from '../../src/model.ts';
import { createUnansweredAsks, type UnansweredAsks } from '../../src/unanswered-asks.ts';
import { createHoldModel } from './transaction.model.ts';

const ME = '11111111-1111-7111-8111-111111111111';
const UNTIL = '2026-11-10T11:00:00.000Z';
const held = (over: Partial<Transaction> = {}): Transaction => ({ id: 'row', kind: 'p2p', direction: 'out', amount: { minor: '60000', currency: 'ILS' }, at: '2026-11-10T09:00:00Z', state: 'pending', transferId: 't-1', holdReleasesAt: UNTIL, counterparty: 'Avi E.', ...over });
const without = (tx: Transaction, field: 'transferId' | 'holdReleasesAt'): Transaction => {
  const { [field]: _gone, ...rest } = tx;
  return rest;
};
const RETURNED = without(held({ state: 'reversed' }), 'holdReleasesAt');
const RELEASED = without(held({ state: 'settled' }), 'holdReleasesAt');
const refusal = (status: number, code: 'IDEMPOTENCY_CONFLICT' | 'FORBIDDEN' | 'PROVIDER_UNAVAILABLE') => new ApiError(status, { type: 'about:blank', title: 'Refused', status, code, traceId: 't' });
const CANCELLED = { id: 't-1', state: 'cancelled' } as unknown as Transfer;

/** `answers` are taken in turn, one per call; `rows` one per load, `undefined` being a load that failed. */
function setup(o: { row?: Transaction; answers?: (() => Promise<Transfer>)[]; rows?: (Transaction | undefined)[]; asks?: UnansweredAsks; prefix?: string } = {}) {
  let row = o.row ?? held();
  let at = new Date('2026-11-10T09:30:00Z');
  let keys = 0;
  const answers = [...(o.answers ?? [])];
  const rows = [...(o.rows ?? [])];
  const calls: [string, string][] = [];
  const loads: string[] = [];
  const model = createHoldModel({
    pay: {
      cancelTransfer: (id, key) => {
        calls.push([id, key]);
        return (answers.shift() ?? (async () => CANCELLED))();
      },
    },
    home: {
      transaction: (id) => (id === row.id ? row : undefined),
      reloadRow: async (id) => {
        loads.push(id);
        if (loads.length > 9) throw new Error('the rows load without end');
        const next = rows.length ? rows.shift() : row;
        if (next) row = next;
        return next;
      },
    },
    id: 'row',
    me: ME,
    asks: o.asks ?? createUnansweredAsks(),
    newKey: () => `${o.prefix ?? 'key'}-${(keys += 1)}`,
    now: () => at,
  });
  return { model, calls, loads, keys: () => keys, row: () => row, offered: () => model.offered(row), clock: (iso: string) => void (at = new Date(iso)) };
}
const lost = () => Promise.reject(new TypeError('Network request failed'));

describe('cancel a held payment (T-1749, REQ-PAY-003)', () => {
  it('is offered only for a pending payment out to a member that has its transfer and its release time', () => {
    const { model } = setup();
    expect(model.offered(held())).toBe(true);
    for (const [name, tx] of Object.entries({
      in: held({ direction: 'in' }),
      settled: held({ state: 'settled' }),
      reversed: held({ state: 'reversed' }),
      card: held({ kind: 'card' }),
      payout: held({ kind: 'payout' }),
      'no transfer': without(held(), 'transferId'),
      'no release time': without(held(), 'holdReleasesAt'),
      'a release time that is no time': held({ holdReleasesAt: 'later' }),
      'a release time that has passed': held({ holdReleasesAt: '2026-11-10T09:30:00.000Z' }),
    }))
      expect(model.offered(tx), name).toBe(false);
  });

  it('makes no call before the confirmation, and none when the member keeps the payment', async () => {
    const h = setup();
    await h.model.confirm(); // nothing was asked yet
    h.model.open();
    expect(h.model.store.get().confirming).toBe('key-1');
    await h.model.keep();
    expect(h.model.store.get()).toMatchObject({ confirming: undefined, busy: false });
    await h.model.confirm();
    expect([h.calls, h.loads]).toEqual([[], []]);
  });

  it('does not open for a row that cannot be cancelled', () => {
    const h = setup({ row: held({ direction: 'in' }) });
    h.model.open();
    expect(h.model.store.get().confirming).toBeUndefined();
    expect(h.keys()).toBe(0);
  });

  it('cancels with one call under one key, loads the rows again and says it was cancelled', async () => {
    const h = setup({ rows: [RETURNED] });
    h.model.open();
    await h.model.confirm();
    expect(h.calls).toEqual([['t-1', 'key-1']]);
    expect(h.loads).toEqual(['row']);
    expect(h.model.store.get()).toMatchObject({ word: 'cancelled', confirming: undefined, busy: false, failed: false, stale: false });
    expect(h.offered()).toBe(false);
    h.model.open();
    await h.model.confirm();
    expect(h.calls).toHaveLength(1);
  });

  it('a second tap while the call runs sends nothing, and the confirmation cannot be left meanwhile', async () => {
    let answer: (t: Transfer) => void = () => undefined;
    const h = setup({ answers: [() => new Promise((r) => (answer = r))], rows: [RETURNED] });
    h.model.open();
    const first = h.model.confirm();
    await h.model.confirm();
    await h.model.keep();
    h.model.open();
    expect(h.model.store.get()).toMatchObject({ busy: true, confirming: 'key-1' });
    answer(CANCELLED);
    await first;
    expect(h.calls).toHaveLength(1);
    expect(h.keys()).toBe(1);
  });

  it.each([
    ['a lost connection', lost],
    ['a server error', () => Promise.reject(refusal(503, 'PROVIDER_UNAVAILABLE'))],
    ['an answer that is no cancelled payment', async () => ({ id: 't-1', state: 'pending_hold' }) as unknown as Transfer],
    ['a refusal', () => Promise.reject(refusal(403, 'FORBIDDEN'))],
  ])('after %s the button stays, says so, and the retry goes under the same key', async (_name, answer) => {
    const h = setup({ answers: [answer], rows: [RETURNED] });
    h.model.open();
    await h.model.confirm();
    expect(h.model.store.get()).toMatchObject({ failed: true, busy: false, confirming: 'key-1', word: undefined });
    expect(h.offered()).toBe(true);
    await h.model.confirm();
    expect(h.calls).toEqual([['t-1', 'key-1'], ['t-1', 'key-1']]);
    expect(h.model.store.get()).toMatchObject({ failed: false, word: 'cancelled' });
  });

  it('a new confirmation mints a new key once the last one is answered', async () => {
    const h = setup({ answers: [() => Promise.reject(refusal(403, 'FORBIDDEN'))], rows: [RETURNED] });
    h.model.open();
    await h.model.keep();
    h.model.open();
    await h.model.confirm();
    await h.model.keep();
    h.model.open();
    await h.model.confirm();
    expect(h.calls.map(([, key]) => key)).toEqual(['key-2', 'key-3']);
  });

  it('keeps the key while the last call has no answer: in a new confirmation, and when the screen is opened again', async () => {
    const asks = createUnansweredAsks();
    const h = setup({ asks, answers: [lost, lost] });
    h.model.open();
    await h.model.confirm();
    await h.model.keep();
    h.model.open();
    await h.model.confirm();
    const again = setup({ asks, prefix: 'later', rows: [RETURNED] });
    again.model.open();
    await again.model.confirm();
    expect([...h.calls, ...again.calls].map(([, key]) => key)).toEqual(['key-1', 'key-1', 'key-1']);
    expect([h.keys(), again.keys()]).toEqual([1, 0]);
  });

  it('leaving the confirmation with no answer loads the rows, and a payment that was cancelled is said to be', async () => {
    const h = setup({ answers: [lost], rows: [RETURNED] });
    h.model.open();
    await h.model.confirm();
    expect(h.loads).toEqual([]);
    await h.model.keep();
    expect(h.loads).toEqual(['row']);
    expect(h.model.store.get()).toMatchObject({ word: 'cancelled', failed: false, confirming: undefined });
  });

  it('a 409 for a payment that was released loads the rows again and says it went through', async () => {
    const h = setup({ answers: [() => Promise.reject(refusal(409, 'IDEMPOTENCY_CONFLICT'))], rows: [RELEASED] });
    h.model.open();
    await h.model.confirm();
    expect(h.loads).toEqual(['row']);
    expect(h.model.store.get()).toMatchObject({ word: 'gone', failed: false, busy: false, confirming: undefined });
    expect(h.offered()).toBe(false);
  });

  it('a release that is still settling has gone through too', async () => {
    const h = setup({ answers: [() => Promise.reject(refusal(409, 'IDEMPOTENCY_CONFLICT'))], rows: [without(held(), 'holdReleasesAt')] });
    h.model.open();
    await h.model.confirm();
    expect(h.model.store.get().word).toBe('gone');
  });

  it('a 409 never says a payment went through that is still on hold or came back', async () => {
    const onHold = setup({ answers: [() => Promise.reject(refusal(409, 'IDEMPOTENCY_CONFLICT'))], rows: [held(), RETURNED] });
    onHold.model.open();
    await onHold.model.confirm();
    expect(onHold.model.store.get()).toMatchObject({ word: undefined, failed: true, confirming: undefined });
    expect(onHold.offered()).toBe(true);
    // That call was answered, so the next confirmation is a new one.
    onHold.model.open();
    await onHold.model.confirm();
    expect(onHold.calls.map(([, key]) => key)).toEqual(['key-1', 'key-2']);

    const back = setup({ answers: [() => Promise.reject(refusal(409, 'IDEMPOTENCY_CONFLICT'))], rows: [RETURNED] });
    back.model.open();
    await back.model.confirm();
    expect(back.model.store.get().word).toBe('cancelled');
  });

  it('when the rows cannot be loaded after a 409 it says neither, offers no cancel, and a retry reads them', async () => {
    const h = setup({ answers: [() => Promise.reject(refusal(409, 'IDEMPOTENCY_CONFLICT'))], rows: [undefined, RELEASED] });
    h.model.open();
    await h.model.confirm();
    expect(h.model.store.get()).toMatchObject({ word: undefined, stale: true, busy: false });
    expect(h.offered()).toBe(false);
    await h.model.reload();
    expect(h.model.store.get()).toMatchObject({ word: 'gone', stale: false });
    expect(h.calls).toHaveLength(1);
  });

  it('while the rows are loaded again they stay out of date and no cancel is offered; a second tap loads nothing more', async () => {
    const h = setup({ answers: [() => Promise.reject(refusal(409, 'IDEMPOTENCY_CONFLICT'))], rows: [undefined, undefined, held()] });
    h.model.open();
    await h.model.confirm();
    for (const [loads, after] of [[2, { stale: true, failed: false }], [3, { stale: false, failed: true }]] as const) {
      const again = h.model.reload();
      expect(h.model.store.get()).toMatchObject({ busy: true, stale: true });
      expect(h.offered()).toBe(false);
      await h.model.reload();
      await again;
      expect(h.loads).toHaveLength(loads);
      expect(h.model.store.get()).toMatchObject({ busy: false, word: undefined, ...after });
    }
    expect(h.offered()).toBe(true);
  });

  it('when the rows cannot be loaded after a cancel, the cancel is still said and no second one is offered', async () => {
    const h = setup({ rows: [undefined] });
    h.model.open();
    await h.model.confirm();
    expect(h.model.store.get()).toMatchObject({ word: 'cancelled', stale: true });
    expect(h.offered()).toBe(false);
  });

  it('no cancel is offered while the rows load after one, nor when they still show the hold', async () => {
    const h = setup({ rows: [held(), RETURNED] });
    const seen: boolean[] = [];
    h.model.store.subscribe(() => void (h.model.store.get().word && seen.push(h.offered())));
    h.model.open();
    await h.model.confirm();
    expect(h.model.store.get()).toMatchObject({ word: 'cancelled', stale: true });
    await h.model.reload();
    expect(h.model.store.get()).toMatchObject({ word: 'cancelled', stale: false });
    expect(seen.length).toBeGreaterThan(2);
    expect(seen).not.toContain(true);
  });

  it('once the release time passes the button is gone and the rows load again once', async () => {
    const h = setup({ rows: [held()] });
    h.model.open();
    h.clock('2026-11-10T10:59:59.999Z');
    await h.model.due();
    expect([h.offered(), h.loads.length]).toEqual([true, 0]);
    h.clock(UNTIL);
    expect(h.offered()).toBe(false);
    await h.model.due();
    await h.model.due();
    expect(h.loads).toEqual(['row']);
    // The server had not released it yet: still no button, and nothing is claimed.
    expect(h.model.store.get()).toMatchObject({ confirming: undefined, word: undefined, failed: false, stale: false });
    expect(h.offered()).toBe(false);
  });

  it('a confirmation pressed after the release time sends nothing', async () => {
    const h = setup({ rows: [RELEASED] });
    h.model.open();
    h.clock(UNTIL);
    await h.model.confirm();
    expect(h.calls).toEqual([]);
    expect(h.loads).toEqual(['row']);
    // No cancel was sent, so there is nothing to say about one.
    expect(h.model.store.get().word).toBeUndefined();
  });

  it('the time passing while a call runs waits for its answer; without one, the rows say what became of the payment', async () => {
    let fail: (e: Error) => void = () => undefined;
    const h = setup({ answers: [() => new Promise((_, no) => (fail = no))], rows: [RELEASED] });
    h.model.open();
    const call = h.model.confirm();
    h.clock(UNTIL);
    await h.model.due();
    expect(h.loads).toEqual([]);
    expect(h.offered()).toBe(true); // the running call stays on the screen
    fail(new TypeError('Network request failed'));
    await call;
    await settled();
    expect(h.loads).toEqual(['row']);
    expect(h.model.store.get()).toMatchObject({ word: 'gone', failed: false, confirming: undefined });
  });

  it('with no answer and the time passed, a row still on hold says it may be out of date and can be loaded again', async () => {
    const h = setup({ answers: [lost], rows: [held(), RETURNED] });
    h.model.open();
    await h.model.confirm();
    h.clock(UNTIL);
    await h.model.due();
    expect(h.model.store.get()).toMatchObject({ word: undefined, failed: false, stale: true });
    await h.model.reload();
    expect(h.model.store.get()).toMatchObject({ word: 'cancelled', stale: false });
  });
});
