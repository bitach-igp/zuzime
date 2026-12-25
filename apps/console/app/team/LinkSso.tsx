'use client';
// "Link your institution sign-in" (T-1815, REQ-AUTH-008): a passkey step-up, then the start of the link of the signed-in person's own
// account. It has no field: nobody else can be named. The browser leaves for the institution and comes back to /sso/return.
import { useState } from 'react';
import { t, type Locale } from '../../src/i18n.ts';
import { beginLink, type LinkError } from '../../src/sso.ts';
import { startSsoLink } from '../sso/actions.ts';
import { passkeyStepUp } from '../step-up-flow.ts';

export function LinkSso({ locale }: { locale: Locale }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<LinkError | undefined>();

  const link = async () => {
    setBusy(true);
    setError(undefined);
    const failed = await beginLink({ stepUp: passkeyStepUp, start: startSsoLink, storage: window.sessionStorage, go: (url) => window.location.assign(url) });
    setError(failed);
    if (failed) setBusy(false);
  };

  return (
    <div className="card">
      <button type="button" disabled={busy} onClick={() => void link()} data-testid="team-link-sso">
        {t('sso.link.button', locale)}
      </button>
      <p className="muted">{t('sso.link.note', locale)}</p>
      {error ? (
        <p className="error" role="alert" data-testid="team-link-sso-error">
          {t(error === 'signed_out' ? 'error.signedOut' : `sso.link.${error}`, locale)}
        </p>
      ) : null}
    </div>
  );
}
