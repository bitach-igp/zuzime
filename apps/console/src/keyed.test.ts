// T-2222 (TST-PO-001, TST-INS-009): a money form keeps its Idempotency-Key with what was typed until the request has a clear answer, so the same
// contents pressed again are the same request; a refusal or a cancelled passkey after a press that was not confirmed does not settle it.
import { ApiError } from '@zuz/sdk';
import { describe, expect, it } from 'vitest';
import type { Result } from './api.ts';
import { leavesOpen, orUnconfirmed, press, UNCONFIRMED, type Kept } from './keyed.ts';

type Step = Result<string> | 'no answer';
const done: Step = { ok: true, value: 'made' };
const refused: Step = { ok: false, code: 'VALIDATION_FAILED' };
const cancelled: Step = { ok: false, code: 'STEP_UP_CANCELLED' };
const open: Step = { ok: false, code: UNCONFIRMED };

function form() {
  const kept: Kept = new Map();
  const keys: string[] = [];
  let n = 0;
  return {
    keys,
    press: (step: Step, what = 'a') =>
      press<string>(
        kept,
        what,
        () => `key-${++n}`,
        async (key) => {
          keys.push(key);
          if (step === 'no answer') throw new Error('network down');
          return step;
        },
      ),
  };
}

describe('the key of a money form (T-2222)', () => {
  it('a success ends the request: the same contents pressed again are a new one', async () => {
    const f = form();
    expect(await f.press(done)).toEqual({ kind: 'done', value: 'made' });
    await f.press(done);
    expect(f.keys).toEqual(['key-1', 'key-2']);
  });

  it('a refusal, or a cancelled passkey, shows its own code and the next press is a new request', async () => {
    const f = form();
    expect(await f.press(refused)).toEqual({ kind: 'refused', code: 'VALIDATION_FAILED' });
    expect(await f.press(cancelled)).toEqual({ kind: 'refused', code: 'STEP_UP_CANCELLED' });
    await f.press(done);
    expect(f.keys).toEqual(['key-1', 'key-2', 'key-3']);
  });

  it.each([['no answer', 'no answer' as Step], ['an unconfirmed answer', open]])('after %s, only a success ends the request: one key, not confirmed until then', async (_name, first) => {
    const f = form();
    for (const step of [first, refused, cancelled, first, refused]) expect(await f.press(step)).toEqual({ kind: 'unknown' });
    expect(await f.press(done)).toEqual({ kind: 'done', value: 'made' });
    expect(f.keys).toEqual(Array(6).fill('key-1'));
    expect(await f.press(refused)).toEqual({ kind: 'refused', code: 'VALIDATION_FAILED' });
    expect(f.keys.at(-1)).toBe('key-2');
  });

  it('two contents in turn keep a key each', async () => {
    const f = form();
    await f.press('no answer', 'a');
    await f.press('no answer', 'b');
    await f.press('no answer', 'a');
    await f.press(done, 'b');
    await f.press(done, 'a');
    expect(f.keys).toEqual(['key-1', 'key-2', 'key-1', 'key-2', 'key-1']);
  });
});

describe('the answers that leave the outcome open (T-2222)', () => {
  const problem = (status: number) => new ApiError(status, { type: 'about:blank', title: 'x', status, code: 'VALIDATION_FAILED' } as never);
  /** An action over one API call, the way `asStaff` answers: an API error by its code, anything else thrown on. */
  const action = (error: unknown) =>
    orUnconfirmed<string>(async (heard) => {
      try {
        return { ok: true, value: await heard(Promise.reject(error)) };
      } catch (e) {
        if (!(e instanceof ApiError)) throw e;
        return { ok: false, code: String(e.code) };
      }
    });

  it('a time-out, a conflict and a 5xx are unconfirmed, by the status whatever the code says; other 4xx are refusals', async () => {
    for (const status of [408, 409, 500, 502, 503, 504]) {
      expect(leavesOpen(status), String(status)).toBe(true);
      expect(await action(problem(status)), String(status)).toEqual({ ok: false, code: UNCONFIRMED });
    }
    for (const status of [400, 401, 403, 404, 422, 429]) {
      expect(leavesOpen(status), String(status)).toBe(false);
      expect(await action(problem(status)), String(status)).toEqual({ ok: false, code: 'VALIDATION_FAILED' });
    }
  });

  it('no answer is thrown on to the browser, and an answer that needs no API call passes through', async () => {
    await expect(action(new TypeError('fetch failed'))).rejects.toThrow('fetch failed');
    expect(await orUnconfirmed(async () => ({ ok: false, code: 'UNAUTHENTICATED' }))).toEqual({ ok: false, code: 'UNAUTHENTICATED' });
    expect(await orUnconfirmed(async (heard) => ({ ok: true, value: await heard(Promise.resolve(1)) }))).toEqual({ ok: true, value: 1 });
  });
});
