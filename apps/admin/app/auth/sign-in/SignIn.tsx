'use client';
// The browser half of staff sign-in (T-1491): options in, the passkey's assertion out, the server actions do the rest. A local development
// build adds the seeded staff personas (T-1489); a production build drops that branch (NODE_ENV is replaced at build).
import { useEffect, useState } from 'react';
import { SIGN_IN_FAILED_COPY } from '../../../src/auth/guard.ts';
import { loadPersonas, personaAssert, rememberPersona, webAuthnAssert } from '../../../src/auth/passkey.ts';
import { finishSignIn, startSignIn } from './actions.ts';

type Persona = { sub: string; name: string };
type Assert = (options: unknown) => Promise<unknown>;

export function SignIn({ demo, returnTo }: { demo: boolean; returnTo: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [personas, setPersonas] = useState<Persona[]>([]);

  useEffect(() => {
    if (demo && loadPersonas) void loadPersonas().then((m) => setPersonas(m.STAFF_PERSONAS.map(({ sub, name }) => ({ sub, name }))));
  }, [demo]);

  const run = async (assert: Assert, persona?: string) => {
    setBusy(true);
    setError(undefined);
    try {
      const begun = await startSignIn();
      if (!begun.ok) return setError(begun.message);
      let response: unknown;
      try {
        response = await assert(begun.options);
      } catch {
        return setError(SIGN_IN_FAILED_COPY);
      }
      const done = await finishSignIn(response, returnTo);
      if (!done.ok) return setError(done.message);
      rememberPersona(persona);
      window.location.assign(done.returnTo);
    } catch {
      setError(SIGN_IN_FAILED_COPY);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p>
        <button className="primary" type="button" disabled={busy} onClick={() => void run(webAuthnAssert)} data-testid="sign-in-passkey">
          Sign in with your passkey
        </button>
      </p>
      {error ? (
        <p role="alert" data-testid="sign-in-error">
          <span className="tag red">{error}</span>
        </p>
      ) : null}
      {personas.length ? (
        <>
          <p className="muted">Local demo: sign in as seeded staff.</p>
          <p>
            {personas.map((p) => (
              <button key={p.sub} type="button" disabled={busy} onClick={() => void run((o) => personaAssert(p.sub, o), p.sub)} data-testid={`persona-${p.sub}`}>
                {p.name}
              </button>
            ))}
          </p>
        </>
      ) : null}
    </>
  );
}
