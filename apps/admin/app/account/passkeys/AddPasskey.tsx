'use client';
// "Add a passkey or security key" (T-1501, REQ-AUTH-009): the browser's create ceremony runs here, on the staff rpId; the options come from, and the
// response goes back to, the server actions, so no token or secret is in page script. The API wants a fresh step-up first: when a call answers
// `step_up` the passkey step-up runs ONCE and the same call is sent once more (the same response: the API keeps the ceremony until it is used).
import { useState } from 'react';
import { ADD_CANCELLED_COPY, ADD_FAILED_COPY, ADD_LABEL, ADD_STEP_UP_CANCELLED_COPY, NICKNAME_MAX, nicknameInput } from '../../../src/account/passkeys-view.ts';
import { passkeyStepUp, webAuthnCreate } from '../../../src/auth/passkey.ts';
import { beginAddPasskey, finishAddPasskey } from './actions.ts';

type Begun = Awaited<ReturnType<typeof beginAddPasskey>>;
type Finished = Awaited<ReturnType<typeof finishAddPasskey>>;

/** The step-up the API asked for, once: false when the person cancelled the passkey prompt. */
const needsStepUp = (r: Begun | Finished): boolean => !r.ok && r.reason === 'step_up';

async function begin(): Promise<Begun | 'cancelled'> {
  const first = await beginAddPasskey();
  if (!needsStepUp(first)) return first;
  return (await passkeyStepUp()) ? beginAddPasskey() : 'cancelled';
}

async function finish(nickname: string | undefined, response: unknown): Promise<Finished | 'cancelled'> {
  const first = await finishAddPasskey(nickname, response);
  if (!needsStepUp(first)) return first;
  return (await passkeyStepUp()) ? finishAddPasskey(nickname, response) : 'cancelled';
}

export function AddPasskey() {
  const [nickname, setNickname] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  /** The whole ceremony; undefined when it went through, else the words for the person. */
  const add = async (): Promise<string | undefined> => {
    const begun = await begin();
    if (begun === 'cancelled') return ADD_STEP_UP_CANCELLED_COPY;
    if (!begun.ok) return begun.message;
    let response: unknown;
    try {
      response = await webAuthnCreate(begun.options);
    } catch {
      return ADD_CANCELLED_COPY;
    }
    const done = await finish(nicknameInput(nickname), response);
    if (done === 'cancelled') return ADD_STEP_UP_CANCELLED_COPY;
    return done.ok ? undefined : done.message;
  };

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const problem = await add();
      if (problem !== undefined) return setError(problem);
      window.location.assign('/account/passkeys?done=added');
    } catch {
      setError(ADD_FAILED_COPY);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <p>
        <label htmlFor="passkey-nickname">Name for it (optional)</label>
        <br />
        <input id="passkey-nickname" name="nickname" type="text" autoComplete="off" maxLength={NICKNAME_MAX} value={nickname} onChange={(e) => setNickname(e.target.value)} />
      </p>
      <p>
        <button className="primary" type="submit" disabled={busy} data-testid="add-passkey">
          {ADD_LABEL}
        </button>
      </p>
      {error ? (
        <p role="alert" data-testid="add-passkey-error">
          <span className="tag red">{error}</span>
        </p>
      ) : null}
    </form>
  );
}
