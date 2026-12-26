'use client';
// The browser half of the return (T-1814): the fragment is read and removed from the address at once, then finished with the verifier
// this tab holds (`finishReturn`). A link attempt (T-1815) says so and leads back to the team page: the person is signed in.
import { useEffect, useRef, useState } from 'react';
import { t, type CopyKey, type Locale } from '../../../src/i18n.ts';
import { finishReturn, type ReturnOutcome } from '../../../src/sso.ts';
import { exchangeSso } from '../actions.ts';

const LINES: Record<Exclude<ReturnOutcome, 'signed_in'>, CopyKey> = {
  linked: 'sso.link.done',
  start_again: 'sso.startAgain',
  refused: 'sso.refused',
  unavailable: 'sso.unavailable',
  off: 'sso.off',
  tooMany: 'sso.tooMany',
  link_refused: 'sso.link.refused',
  link_unavailable: 'sso.link.unavailable',
  link_unconfirmed: 'sso.link.unconfirmed',
  link_tooMany: 'sso.link.tooMany',
};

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

  const linking = outcome === 'linked' || outcome?.startsWith('link_');

  return (
    <>
      <p role="status">{t(outcome === undefined ? 'sso.working' : LINES[outcome], locale)}</p>
      {outcome === 'linked' ? <p className="muted">{t('sso.link.note', locale)}</p> : null}
      {outcome === undefined ? null : linking ? (
        <p>
          <a href="/team" data-testid="sso-team">{t('sso.link.team', locale)}</a>
        </p>
      ) : (
        <p>
          <a href="/sign-in" data-testid="sso-sign-in">{t('sso.signIn', locale)}</a>
        </p>
      )}
    </>
  );
}
