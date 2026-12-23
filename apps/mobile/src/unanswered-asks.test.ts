// TST-PAY-004, TST-PAY-005 (T-1959): one key for one ask until its answer is known. The piece knows nothing of requests or splits.
import { describe, expect, it } from 'vitest';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { NoPasskey, PasskeyCancelled } from './passkeys.ts';
import { createAskGate, createUnansweredAsks, madeNothing, READ_MS, type Ask } from './unanswered-asks.ts';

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
  const send = (a: Ask, call: () => Promise<{ id?: unknown } | undefined> = lost, opts?: Parameters<typeof asks.send>[4]) =>
    asks.send(a, () => `key-${++n}`, (key) => (keys.push(key), call()), readable, opts).then(() => 'answered', () => 'thrown');
  /** A call that waits: `answer` or `refuse` lets it go. */
  const waiting = (a: Ask, opts?: Parameters<typeof asks.send>[4]) => {
    let answer!: (v: { id: string }) => void;
    let refuse!: (e: unknown) => void;
    const done = send(a, () => new Promise((res, rej) => ((answer = res), (refuse = rej))), opts);
    return { done, answer: () => answer({ id: 'x' }), refuse: (e: unknown) => refuse(e) };
  };
  return { asks, keys, send, waiting };
}
const refuses = (e: unknown) => async (): Promise<never> => {
  throw e;
};

describe('which throws say a try made nothing (TST-PAY-005)', () => {
  it.each([
    [400, 'VALIDATION_FAILED'],
    [401, 'STEP_UP_REQUIRED'],
    [403, 'FORBIDDEN'],
    [404, 'FEATURE_OFF'],
    [409, 'IDEMPOTENCY_CONFLICT'],
    [422, 'LIMIT_EXCEEDED'],
  ] as const)('a refusal %i %s', (status, code) => expect(madeNothing(problem(status, code))).toBe(true));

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
  ])('%s leaves it open', (_n, e) => expect(madeNothing(e)).toBe(false));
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

  it('holds 20 of a kind: a 21st is refused without a call and no open key is lost; another kind has room', async () => {
    const t = setup();
    for (let i = 0; i < 20; i++) await t.send(ask(`i${i}`));
    expect([t.asks.full(ask('i20')), t.asks.full(ask('i0')), t.asks.full(ask('i20', { kind: 'other' }))]).toEqual([true, false, false]);
    expect(await t.send(ask('i20'), ok)).toBe('thrown');
    expect(t.keys).toHaveLength(20);
    await t.send(ask('i0'));
    await t.send(ask('i20', { kind: 'other' }));
    expect(t.keys.slice(20)).toEqual(['key-1', 'key-21']);
    expect(t.asks.store.get().items).toHaveLength(21);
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
    expect([seen[0], seen.at(-1)]).toEqual([1, 0]);
  });
});

describe('a refusal ends a key only when no try under it is unknown (TST-PAY-005)', () => {
  const refusals = [problem(401, 'UNAUTHENTICATED'), problem(404, 'FEATURE_OFF'), problem(422, 'LIMIT_EXCEEDED'), new PasskeyCancelled(), new NoPasskey()];

  it.each(refusals)('on a first try %s ends it', async (e) => {
    const t = setup();
    await t.send(ask('a'), refuses(e));
    expect(t.asks.open('m1', 'thing')).toBe(false);
  });

  it.each(refusals)('after a try with no answer %s keeps it, however often', async (e) => {
    const t = setup();
    await t.send(ask('a'));
    await t.send(ask('a'), refuses(e));
    await t.send(ask('a'), refuses(e));
    await t.send(ask('a'), ok);
    expect(t.keys).toEqual(['key-1', 'key-1', 'key-1', 'key-1']);
    expect(t.asks.open('m1', 'thing')).toBe(false);
  });

  it.each(['first', 'second'] as const)('of two calls out, a refusal of the %s keeps the key; both refused end it', async (which) => {
    const t = setup();
    const calls = [t.waiting(ask('a')), t.waiting(ask('a'))];
    const [one, two] = which === 'first' ? calls : [calls[1]!, calls[0]!];
    one!.refuse(problem(422, 'LIMIT_EXCEEDED'));
    await one!.done;
    expect(t.asks.open('m1', 'thing')).toBe(true);
    two!.refuse(problem(422, 'LIMIT_EXCEEDED'));
    await two!.done;
    expect(t.asks.open('m1', 'thing')).toBe(false);
  });

  it('the key that names something else goes whatever is out', async () => {
    const t = setup();
    await t.send(ask('a'));
    await t.send(ask('a'), refuses(problem(409, 'IDEMPOTENCY_CONFLICT')));
    expect(t.asks.open('m1', 'thing')).toBe(false);
  });

  it('a caller may keep the key on a conflict, and that try is not counted out (T-1962)', async () => {
    const t = setup();
    const conflict = refuses(problem(409, 'IDEMPOTENCY_CONFLICT'));
    await t.send(ask('a'), conflict, { keepOnConflict: true });
    expect(t.asks.keyOf(ask('a'))).toBe('key-1');
    // Two tries are counted now, so one refusal does not end the key.
    await t.send(ask('a'), refuses(problem(422, 'LIMIT_EXCEEDED')), { keepOnConflict: true });
    expect(t.asks.keyOf(ask('a'))).toBe('key-1');
  });

  it('what the caller calls final ends the key whatever other tries are out; anything else follows the rule (T-1962)', async () => {
    const t = setup();
    const final = (e: unknown) => e instanceof ApiError && 'transferId' in e.problem;
    const proven = refuses(new ApiError(409, { type: 'about:blank', title: 'x', status: 409, code: 'QUOTE_EXPIRED', transferId: 't1' } as ApiProblem));
    await t.send(ask('a'));
    await t.send(ask('a'), refuses(problem(409, 'QUOTE_EXPIRED')), { final });
    expect(t.asks.keyOf(ask('a'))).toBe('key-1');
    await t.send(ask('a'), proven, { final });
    expect(t.asks.keyOf(ask('a'))).toBeUndefined();
  });

  it('a refusal the caller says made nothing ends a lone key, and not one with a try unknown (T-1962)', async () => {
    const t = setup();
    const refused = (e: unknown) => e instanceof ApiError && e.problem.code === 'QUOTE_EXPIRED';
    const expired = refuses(problem(409, 'QUOTE_EXPIRED'));
    await t.send(ask('a'), expired, { refused });
    expect(t.asks.keyOf(ask('a'))).toBeUndefined();
    await t.send(ask('b'));
    await t.send(ask('b'), expired, { refused });
    expect(t.asks.keyOf(ask('b'))).toBe('key-2');
  });

  it('a key settled from outside goes, by key; word is left only when asked for and the key was open (T-1962)', async () => {
    const t = setup();
    await t.send(ask('a'));
    await t.send(ask('b'));
    t.asks.settle('key-1');
    expect([t.asks.keyOf(ask('a')), t.asks.keyOf(ask('b')), t.asks.landed('m1', 'thing')]).toEqual([undefined, 'key-2', false]);
    t.asks.settle('key-2', true);
    expect([t.asks.keyOf(ask('b')), t.asks.landedSame(ask('b'))]).toEqual([undefined, true]);
    t.asks.seen('m1', 'thing');
    t.asks.settle('key-2', true);
    expect(t.asks.landed('m1', 'thing')).toBe(false);
  });
});

describe('an answer that comes after the member left (TST-PAY-004)', () => {
  it('leaves word for that kind until it is seen; only the answer that ends the key does', async () => {
    const t = setup();
    let gone = false;
    const opts = { gone: () => gone };
    const first = t.waiting(ask('a'), opts);
    gone = true;
    first.answer();
    await first.done;
    expect([t.asks.landed('m1', 'thing'), t.asks.landed('m1', 'other'), t.asks.landed('m2', 'thing')]).toEqual([true, false, false]);
    t.asks.seen('m1', 'other');
    expect(t.asks.landed('m1', 'thing')).toBe(true);
    t.asks.seen('m1', 'thing');
    expect(t.asks.landed('m1', 'thing')).toBe(false);
  });

  it.each(['the member is there', 'another call answered first', 'it was refused', 'the member signed out'] as const)('none when %s', async (why) => {
    const t = setup();
    const gone = why !== 'the member is there';
    const first = t.waiting(ask('a'), { gone: () => gone });
    if (why === 'another call answered first') await t.send(ask('a'), ok);
    if (why === 'the member signed out') t.asks.clear();
    if (why === 'it was refused') first.refuse(problem(422, 'LIMIT_EXCEEDED'));
    else first.answer();
    expect(await first.done).toBe(why === 'it was refused' ? 'thrown' : 'answered');
    expect(t.asks.landed('m1', 'thing')).toBe(false);
  });
});

describe('a press that needs reading first (TST-PAY-004)', () => {
  const clock = () => {
    let at = 0;
    return { now: () => at, pass: (ms = READ_MS) => void (at += ms) };
  };

  it('another intent is held back until it could be read, and a fast second tap does not pass', async () => {
    const t = setup();
    const c = clock();
    const gate = createAskGate(t.asks, c.now);
    expect(gate.press(ask('a'))).toBe(true);
    await t.send(ask('a'));
    expect(gate.press(ask('a'))).toBe(true);
    expect(gate.press(ask('b'))).toBe(false);
    c.pass(READ_MS - 1);
    expect(gate.press(ask('b'))).toBe(false);
    c.pass(1);
    expect(gate.press(ask('b'))).toBe(true);
    expect(gate.press(ask('a'))).toBe(true);
    expect(gate.press(ask('b'))).toBe(false);
    c.pass();
    expect(gate.press(ask('c'))).toBe(false);
    c.pass();
    expect(gate.press(ask('c'))).toBe(true);
    expect(gate.press(ask('b', { kind: 'other' }))).toBe(true);
    expect(gate.press(ask('b', { member: 'm2' }))).toBe(true);
  });

  it('the same words after they landed unseen are held once; other words are not', async () => {
    const t = setup();
    const c = clock();
    const gate = createAskGate(t.asks, c.now);
    const first = t.waiting(ask('a'), { gone: () => true });
    first.answer();
    await first.done;
    expect(gate.press(ask('b'))).toBe(true);
    expect(gate.press(ask('a'))).toBe(false);
    c.pass();
    expect(gate.press(ask('a'))).toBe(true);
    await t.send(ask('a'), ok);
    expect(t.asks.landed('m1', 'thing')).toBe(false);
  });

  it('words of one kind are never pushed out by those of another (T-1962)', async () => {
    const t = setup();
    const land = async (a: Ask) => {
      const w = t.waiting(a, { gone: () => true, word: () => 'done' });
      w.answer();
      await w.done;
    };
    await land(ask('mine'));
    for (let i = 0; i < 25; i += 1) await land(ask(`x${i}`, { kind: 'other' }));
    expect(t.asks.words('m1', 'thing').map((w) => w.intent[0])).toEqual(['mine']);
    // Each kind keeps its newest twenty.
    expect(t.asks.words('m1', 'other').map((w) => w.intent[0])).toEqual(Array.from({ length: 20 }, (_, i) => `x${i + 5}`));
  });

  it('a clock moved back holds no press (T-1962)', async () => {
    const t = setup();
    let at = 1_000_000;
    const gate = createAskGate(t.asks, () => at);
    await t.send(ask('a'));
    expect(gate.press(ask('b'))).toBe(false);
    at -= 500_000;
    expect(gate.press(ask('b'))).toBe(true);
    gate.pause();
    at -= 1;
    expect(gate.press(ask('a'))).toBe(true);
  });

  it('pause ignores every press until what was said could be read', () => {
    const c = clock();
    const gate = createAskGate(createUnansweredAsks(), c.now);
    gate.pause();
    expect(gate.press(ask('a'))).toBe(false);
    c.pass();
    expect(gate.press(ask('a'))).toBe(true);
  });
});
