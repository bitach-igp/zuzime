// The rule of a form that moves money (T-2222, REQ-PO-001, REQ-INS-009): the Idempotency-Key stays with what was typed until the request has a
// clear answer, so the same contents pressed again are the same request and other contents are another one. No answer, a time-out, a 5xx and a
// conflict leave it open whether the request was carried out; only the API's success settles such a press.
import { statusOf, type Result } from './api.ts';
import { keyFor, type Kept } from './webhooks.ts';

export type { Kept };

/** The code a server action hands back when whether the request was carried out is open. */
export const UNCONFIRMED = 'UNCONFIRMED';

/** Read from the status: a gateway's own page carries no code of the API's. */
export const leavesOpen = (status: number): boolean => status === 408 || status === 409 || status >= 500;

/**
 * For a server action: `run` passes its API call through `heard`. A failed call with an open status is answered as unconfirmed; one with no
 * answer at all is thrown on by `asStaff`, so the action itself fails in the browser.
 */
export async function orUnconfirmed<T>(run: (heard: <V>(call: Promise<V>) => Promise<V>) => Promise<Result<T>>): Promise<Result<T>> {
  let status = 0;
  const r = await run((call) =>
    call.catch((e: unknown) => {
      status = statusOf(e) ?? 0;
      throw e;
    }),
  );
  return !r.ok && leavesOpen(status) ? { ok: false, code: UNCONFIRMED } : r;
}

export type Pressed<T> = { kind: 'done'; value: T } | { kind: 'refused'; code: string } | { kind: 'unknown' };

/** One press of a form. `what` is the request's contents as they are sent. */
export async function press<T>(kept: Kept, what: string, newKey: () => string, call: (key: string) => Promise<Result<T>>): Promise<Pressed<T>> {
  const key = keyFor(kept, what, newKey);
  const r = await call(key).catch((): Result<T> => ({ ok: false, code: UNCONFIRMED }));
  if (r.ok) {
    kept.delete(what);
    return { kind: 'done', value: r.value };
  }
  if (r.code === UNCONFIRMED) kept.set(what, { key, unclear: true });
  // A refusal of the same contents, or a cancelled passkey, does not settle a press that was not confirmed.
  if (kept.get(what)?.unclear) return { kind: 'unknown' };
  kept.delete(what);
  return { kind: 'refused', code: r.code };
}
