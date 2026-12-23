// TST-PAY-004, TST-PAY-005 (T-1959): one key for one ask until its answer is known. The piece knows nothing of requests or splits.
import { describe, expect, it } from 'vitest';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { createAskGate, createUnansweredAsks, keyEnds, type Ask } from './unanswered-asks.ts';

const problem = (status: number, code: ApiProblem['code'], title: string = code) => new ApiError(status, { type: 'about:blank', title, status, code });
const ask = (intent: string, over: Partial<Ask> = {}): Ask => ({ member: 'm1', kind: 'thing', intent: [intent], ...over });
const lost = async (): Promise<never> => {
  throw new TypeError('Network request failed');
};
const ok = async () => ({ id: 'x' });
const readable = (v: { id?: unknown } | undefined) => typeof v?.id === 'string';

function setup() {
  const asks = createUnansweredAsks();
  let n = 0;
  const keys: string[] = [];
  const send = (a: Ask, call: () => Promise<{ id?: unknown } | undefined> = lost) =>
    asks.send(a, () => `key-${++n}`, (key) => (keys.push(key), call()), readable).then(() => 'answered', () => 'thrown');
  return { asks, keys, send };
}

describe('what ends a key (TST-PAY-005)', () => {
  it.each([
    [400, 'VALIDATION_FAILED'],
    [401, 'STEP_UP_REQUIRED'],
    [403, 'FORBIDDEN'],
    [404, 'FEATURE_OFF'],
    [409, 'IDEMPOTENCY_CONFLICT'],
    [422, 'LIMIT_EXCEEDED'],
  ] as const)('a refusal %i %s', (status, code) => expect(keyEnds(problem(status, code))).toBe(true));

  it.each([
    ['no answer', new TypeError('Network request failed')],
    ['a body that is not JSON', new SyntaxError('Unexpected token <')],
    ['408', problem(408, 'VALIDATION_FAILED')],
    ['another 409', problem(409, 'QUOTE_EXPIRED')],
    ['429', problem(429, 'RATE_LIMITED')],
    ['499', problem(499, 'VALIDATION_FAILED')],
    ['500', problem(500, 'PROVIDER_UNAVAILABLE')],
    ['503', problem(503, 'PROVIDER_UNAVAILABLE')],
    ['a 4xx that is not a problem document', problem(403, 'FORBIDDEN', 'Unexpected response')],
  ])('%s leaves it open', (_n, e) => expect(keyEnds(e)).toBe(false));
});

describe('the open keys (TST-PAY-004, TST-PAY-005)', () => {
  it('the key is kept before the call leaves, repeats until an answer, and is gone after one', async () => {
    const t = setup();
    let during = false;
    await t.send(ask('a'), async () => ((during = t.asks.open('m1', 'thing')), lost()));
    expect(during).toBe(true);
    await t.send(ask('a'));
    expect(await t.send(ask('a'), ok)).toBe('answered');
    expect(t.asks.open('m1', 'thing')).toBe(false);
    await t.send(ask('a'));
    expect(t.keys).toEqual(['key-1', 'key-1', 'key-1', 'key-2']);
  });

  it.each([undefined, {}])('an answer that cannot be read (%j) is thrown and keeps the key', async (body) => {
    const t = setup();
    expect(await t.send(ask('a'), async () => body)).toBe('thrown');
    await t.send(ask('a'), ok);
    expect(t.keys).toEqual(['key-1', 'key-1']);
  });

  it('another intent and another kind have their own keys, and changing back finds the first', async () => {
    const t = setup();
    await t.send(ask('a'));
    await t.send(ask('b'));
    await t.send(ask('a', { kind: 'other' }));
    await t.send(ask('a'));
    expect(t.keys).toEqual(['key-1', 'key-2', 'key-3', 'key-1']);
    expect(t.asks.open('m1', 'none')).toBe(false);
  });

  it('a late answer ends its own key only, never a later one', async () => {
    const t = setup();
    let finish!: (v: { id: string }) => void;
    const first = t.send(ask('a'), () => new Promise((r) => (finish = r)));
    await t.send(ask('a'), ok);
    await t.send(ask('a'));
    finish({ id: 'x' });
    await first;
    await t.send(ask('a'));
    expect(t.keys).toEqual(['key-1', 'key-1', 'key-2', 'key-2']);
  });

  it('holds 20, dropping the oldest', async () => {
    const t = setup();
    for (let i = 0; i < 21; i++) await t.send(ask(`i${i}`));
    await t.send(ask('i1'));
    await t.send(ask('i20'));
    await t.send(ask('i0'));
    expect(t.keys.slice(21)).toEqual(['key-2', 'key-21', 'key-22']);
    expect(t.asks.store.get().items).toHaveLength(20);
  });

  it('one member only: another never gets the key, and clear empties it', async () => {
    const t = setup();
    await t.send(ask('a'));
    expect(t.asks.open('m2', 'thing')).toBe(false);
    await t.send(ask('a', { member: 'm2' }));
    expect(t.asks.store.get().items).toHaveLength(1);
    t.asks.clear();
    expect(t.asks.open('m2', 'thing')).toBe(false);
    await t.send(ask('a', { member: 'm2' }));
    expect(t.keys).toEqual(['key-1', 'key-2', 'key-3']);
  });

  it('tells a screen when a key opens and when it goes', async () => {
    const t = setup();
    const seen: number[] = [];
    t.asks.store.subscribe(() => seen.push(t.asks.store.get().items.length));
    await t.send(ask('a'), ok);
    expect(seen).toEqual([1, 0]);
  });
});

describe('a changed intent while a key is open (TST-PAY-004)', () => {
  it('is held back once and goes on the second press; the same intent and a fresh screen with nothing open go at once', async () => {
    const t = setup();
    const press = createAskGate(t.asks);
    expect(press(ask('a'))).toBe(true);
    await t.send(ask('a'));
    expect(press(ask('a'))).toBe(true);
    expect(press(ask('b'))).toBe(false);
    expect(press(ask('c'))).toBe(false);
    expect(press(ask('c'))).toBe(true);
    expect(press(ask('a'))).toBe(true);
    expect(press(ask('c'))).toBe(false);
    expect(press(ask('b', { kind: 'other' }))).toBe(true);
    expect(press(ask('b', { member: 'm2' }))).toBe(true);
  });
});
