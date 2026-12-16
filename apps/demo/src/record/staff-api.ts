// The recordings' and the screenshot script's calls to the admin API as real staff (T-1657, REQ-AUTH-009, ADR-020 sections 3 and 4).
// A persona signs in once with its passkey, at the API's clock, so the session is a live `identity.staff_session` and the token's `sub` and
// `sid` are the account's and the session's real ids. Every call signs a fresh 5-minute token at the API's clock; a 401 `UNAUTHENTICATED`
// (the clock moved past the session's idle or absolute limit) signs in again and retries once; a 401 `STEP_UP_REQUIRED` runs the staff
// step-up ceremony and retries once. A failure names the method, the path, the status and the problem code, never a token, a session
// secret or a body. Development only: the demo passkeys are public (the API must be on this machine).
import type { PasskeyAuthenticationOptions } from '@zuz/ports';
import { apiBase, assertLoopback, staffSignIn, staffToken, type StaffKey, type StaffSignIn } from '../staff.ts';
import { staffPasskeyOf } from '../personas.ts';

export interface RecordStaffOptions {
  /** The API, with or without /v1. */
  apiUrl: string;
  key: StaffKey;
  /** The API's clock: the panel's `/health` in the recordings and the screenshot script. */
  apiNow: () => Promise<Date>;
  /** For tests: where requests go (default: the global `fetch`). */
  fetch?: typeof fetch;
}

export interface StaffCallOptions {
  persona: string;
  body?: unknown;
  key?: string;
}

interface Held {
  session: StaffSignIn;
  stepUp?: string | undefined;
}

const problemCode = (text: string): string => {
  try {
    return String((JSON.parse(text) as { code?: unknown }).code ?? '');
  } catch {
    return '';
  }
};

export function recordStaff(opts: RecordStaffOptions): { call<T>(method: string, pathname: string, o: StaffCallOptions): Promise<T> } {
  assertLoopback(opts.apiUrl, 'the API the recordings call as staff');
  const send = opts.fetch ?? fetch;
  const target = { apiUrl: opts.apiUrl };
  const held = new Map<string, Promise<Held>>();

  const signIn = (persona: string): Promise<Held> => {
    const made = (async (): Promise<Held> => ({ session: await staffSignIn(target, opts.key, persona, await opts.apiNow()) }))();
    held.set(persona, made);
    made.catch(() => held.delete(persona));
    return made;
  };

  /** The ceremony: the options, then the persona's passkey's signed answer, both with this session's own token. */
  const stepUp = async (h: Held, persona: string): Promise<string> => {
    const post = async (body: unknown): Promise<{ options?: PasskeyAuthenticationOptions; stepUpToken?: string }> => {
      const res = await send(`${apiBase(target)}/admin/auth/step-up`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await staffToken(h.session, opts.key, await opts.apiNow())}` }, body: JSON.stringify(body) });
      const text = await res.text();
      if (!res.ok) throw new Error(`POST /admin/auth/step-up answered ${res.status}: ${problemCode(text)}`);
      return JSON.parse(text) as { options?: PasskeyAuthenticationOptions; stepUpToken?: string };
    };
    const begun = await post({});
    if (!begun.options) throw new Error(`Step-up for ${persona} returned no options`);
    const done = await post({ response: await (await staffPasskeyOf(persona)).authenticate(begun.options) });
    if (!done.stepUpToken) throw new Error(`Step-up for ${persona} returned no token`);
    return done.stepUpToken;
  };

  async function call<T>(method: string, pathname: string, o: StaffCallOptions): Promise<T> {
    let h = await (held.get(o.persona) ?? signIn(o.persona));
    let signedAgain = false;
    let steppedUp = false;
    for (;;) {
      const token = await staffToken(h.session, opts.key, await opts.apiNow());
      const res = await send(`${apiBase(target)}${pathname}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.key ? { 'idempotency-key': o.key } : {}), ...(h.stepUp ? { 'x-step-up': h.stepUp } : {}) },
        ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
      });
      const text = await res.text();
      if (res.ok) return JSON.parse(text) as T;
      const code = problemCode(text);
      if (res.status === 401 && code === 'UNAUTHENTICATED' && !signedAgain) {
        signedAgain = true;
        h = await signIn(o.persona);
        continue;
      }
      if (res.status === 401 && code === 'STEP_UP_REQUIRED' && !steppedUp) {
        steppedUp = true;
        h.stepUp = await stepUp(h, o.persona);
        continue;
      }
      throw new Error(`${method} ${pathname} answered ${res.status}${code ? `: ${code}` : ''}`);
    }
  }
  return { call };
}
