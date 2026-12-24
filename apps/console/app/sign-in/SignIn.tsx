'use client';
// The browser half of sign-in (T-0608): options in, the platform authenticator's assertion out, and the
// server actions do the rest. A local development build adds the seeded demo staff; a production build
// drops that branch (NODE_ENV is replaced at build), so the personas never ship.
import { useEffect, useState } from 'react';
import { t, type Locale } from '../../src/i18n.ts';
import { loadPersonas, personaAssert, rememberPersona, webAuthnAssert } from '../../src/passkey.ts';
import { beginSso, type SsoError } from '../../src/sso.ts';
import { startSso } from '../sso/actions.ts';
import { beginSignIn, finishSignIn } from './actions.ts';

type Persona = { key: string; name: string };
type Assert = (options: unknown) => Promise<unknown>;

export function SignIn({ demo, locale, institution }: { demo: boolean; locale: Locale; institution?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'rejected' | 'unavailable' | 'cancelled' | undefined>();
  const [ssoError, setSsoError] = useState<SsoError | undefined>();
  const [personas, setPersonas] = useState<Persona[]>([]);

  useEffect(() => {
    if (demo && loadPersonas) {
      void loadPersonas().then((m) => setPersonas(m.PERSONAS.filter((p) => p.staff).map(({ key, name }) => ({ key, name }))));
    }
  }, [demo]);

  const viaInstitution = async (id: string) => {
    setBusy(true);
    setError(undefined);
    setSsoError(undefined);
    const failed = await beginSso(id, startSso, window.sessionStorage, (url) => window.location.assign(url));
    setSsoError(failed);
    if (failed) setBusy(false);
  };

  const run = async (assert: Assert) => {
    setBusy(true);
    setError(undefined);
    setSsoError(undefined);
    try {
      const begun = await beginSignIn();
      if (!begun.ok) return setError(begun.error);
      let response: unknown;
      try {
        response = await assert(begun.options);
      } catch {
        return setError('cancelled');
      }
      const done = await finishSignIn(response);
      if (!done.ok) return setError(done.error);
      window.location.assign('/');
    } finally {
      setBusy(false);
    }
  };

  const asPersona = (key: string): Assert => async (options) => {
    const response = await personaAssert(key, options);
    rememberPersona(key);
    return response;
  };

  return (
    <>
      <div className="row">
        <button className="primary" type="button" disabled={busy} onClick={() => {
            rememberPersona(undefined);
            void run(webAuthnAssert);
          }} data-testid="sign-in-passkey">
          {t('signin.passkey', locale)}
        </button>
        {institution ? (
          <button type="button" disabled={busy} onClick={() => void viaInstitution(institution)} data-testid="sign-in-sso">
            {t('signin.sso', locale)}
          </button>
        ) : null}
      </div>
      {error ? (
        <p className="error" role="alert" data-testid="sign-in-error">
          {t(`signin.error.${error}`, locale)}
        </p>
      ) : null}
      {ssoError ? (
        <p className="error" role="alert" data-testid="sign-in-sso-error">
          {t(`sso.${ssoError}`, locale)}
        </p>
      ) : null}
      {personas.length ? (
        <>
          <p className="muted">{t('signin.demo', locale)}</p>
          <div className="row">
            {personas.map((p) => (
              <button key={p.key} type="button" disabled={busy} onClick={() => void run(asPersona(p.key))} data-testid={`persona-${p.key}`}>
                {p.name}
              </button>
            ))}
          </div>
        </>
      ) : null}
    </>
  );
}
