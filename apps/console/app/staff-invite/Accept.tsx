'use client';
// The invite page's one button (T-1802), and a way to set the invite aside. The answer stays on screen after the action
// ended the cookie, so this component is rendered whether or not an invite is still kept.
import { useState } from 'react';
import { t, type Locale } from '../../src/i18n.ts';
import { canAccept, messageKeyOf, pressAccept, type Outcome } from '../../src/staff-invite.ts';
import { acceptStaffInvite, forgetStaffInvite } from './actions.ts';

export function Accept({ locale, waiting, institution }: { locale: Locale; waiting: boolean; institution?: string }) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | undefined>();
  const accept = async () => {
    setBusy(true);
    const next = await pressAccept(acceptStaffInvite);
    if ('go' in next) return window.location.assign(next.go);
    setOutcome(next.show);
    setBusy(false);
  };
  const open = canAccept(outcome, waiting);
  return (
    <div className="card">
      {outcome ? (
        <p role="status" data-testid="invite-message">{t(messageKeyOf(outcome), locale)}</p>
      ) : waiting ? null : (
        <p>{t('invite.none', locale)}</p>
      )}
      {open ? (
        <>
          <p>{t('invite.intro', locale)}</p>
          {institution ? <p className="muted">{t('invite.signedInAt', locale, { institution })}</p> : null}
          <div className="row">
            <button className="primary" type="button" disabled={busy} onClick={() => void accept()} data-testid="invite-accept">{t('invite.accept', locale)}</button>
            <form action={forgetStaffInvite}>
              <button type="submit" disabled={busy} data-testid="invite-forget">{t('invite.forget', locale)}</button>
            </form>
          </div>
          <p className="muted">{t('invite.forget.hint', locale)}</p>
        </>
      ) : outcome?.kind === 'joined' || outcome?.kind === 'signed_out' ? (
        <p><a href="/sign-in" data-testid="invite-sign-in">{t('invite.signIn', locale)}</a></p>
      ) : (
        <p><a href="/" data-testid="invite-home">{t('invite.home', locale)}</a></p>
      )}
    </div>
  );
}
