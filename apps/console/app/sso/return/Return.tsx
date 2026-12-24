'use client';
// The browser half of the return (T-1814): the fragment is read and removed from the address at once, then finished with the verifier
// this tab holds (`finishReturn`).
import { useEffect, useRef, useState } from 'react';
import { t, type Locale } from '../../../src/i18n.ts';
import { finishReturn, type ReturnOutcome } from '../../../src/sso.ts';
import { exchangeSso } from '../actions.ts';

export function Return({ locale }: { locale: Locale }) {
  const [outcome, setOutcome] = useState<Exclude<ReturnOutcome, 'signed_in'> | undefined>();
  // The fragment is read once: a second run of the effect would find the address already without it.
  const read = useRef(false);

  useEffect(() => {
    if (read.current) return;
    read.current = true;
    const { hash, pathname } = window.location;
    const strip = () => window.history.replaceState(null, '', pathname);
    strip();
    setTimeout(() => {
      // Again after the router's own effects have run, so that it does not write the fragment back.
      strip();
      void finishReturn({ hash, storage: window.sessionStorage, exchange: exchangeSso }).then((o) => {
        if (o === 'signed_in') window.location.assign('/');
        else setOutcome(o);
      });
    }, 0);
  }, []);

  return (
    <>
      <p role="status">{t(outcome === undefined ? 'sso.working' : outcome === 'start_again' ? 'sso.startAgain' : `sso.${outcome}`, locale)}</p>
      {outcome === undefined ? null : (
        <p>
          <a href="/sign-in" data-testid="sso-sign-in">{t('sso.signIn', locale)}</a>
        </p>
      )}
    </>
  );
}
