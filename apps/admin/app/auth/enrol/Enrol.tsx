'use client';
// The browser half of enrolment (T-1491): the invite code, then a new passkey. The code is typed or pasted (grouped or not) and goes to the
// server action only; it is never put in a URL, a log line or an error message.
import { useState } from 'react';
import { ENROL_CANCELLED_COPY, ENROL_INVALID_COPY } from '../../../src/auth/guard.ts';
import { webAuthnCreate } from '../../../src/auth/passkey.ts';
import { finishEnrol, startEnrol } from './actions.ts';

export function Enrol() {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const begun = await startEnrol(code);
      if (!begun.ok) return setError(begun.message);
      let response: unknown;
      try {
        response = await webAuthnCreate(begun.options);
      } catch {
        return setError(ENROL_CANCELLED_COPY);
      }
      const done = await finishEnrol(code, response);
      if (!done.ok) return setError(done.message);
      setCode('');
      window.location.assign('/');
    } catch {
      setError(ENROL_INVALID_COPY);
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
        <label htmlFor="invite-code">Invite code</label>
        <br />
        <input id="invite-code" name="code" type="text" maxLength={160} autoComplete="off" autoCapitalize="characters" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} required />
      </p>
      <p>
        <button className="primary" type="submit" disabled={busy || code.trim() === ''} data-testid="enrol-submit">
          Create your passkey
        </button>
      </p>
      {error ? (
        <p role="alert" data-testid="enrol-error">
          <span className="tag red">{error}</span>
        </p>
      ) : null}
    </form>
  );
}
