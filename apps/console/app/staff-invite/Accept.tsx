'use client';
// The invite page (T-1802, T-1896): once open it asks what the kept invite is for, shows the institution, the role and the end,
// and only then the one button that accepts it; beside it, a way to set the invite aside. The answer stays on screen after the
// action ended the cookie, so this component is rendered whether or not an invite is still kept.
import { useEffect, useState } from 'react';
import { intlLocale, t, type Locale } from '../../src/i18n.ts';
import { canAccept, canLookAgain, messageKeyOf, openInvite, pressAccept, type Outcome, type View } from '../../src/staff-invite.ts';
import { roleKey } from '../../src/team.ts';
import { acceptStaffInvite, forgetStaffInvite, viewStaffInvite } from './actions.ts';

export function Accept({ locale, waiting, institution }: { locale: Locale; waiting: boolean; institution?: string }) {
  const [asking, setAsking] = useState(waiting);
  const [view, setView] = useState<View | undefined>();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | undefined>();
  const look = async () => {
    const next = await openInvite(viewStaffInvite);
    setView(next);
    setOutcome(undefined);
    setAsking(false);
  };
  useEffect(() => {
    if (waiting) void look();
    // Once, when the page opens: a cookie the answer ended does not ask again.
  }, []);
  const accept = async (shown: string) => {
    setBusy(true);
    const next = await pressAccept(() => acceptStaffInvite(shown));
    if ('go' in next) return window.location.assign(next.go);
    setOutcome(next.show);
    setBusy(false);
  };
  const said = outcome ?? (view && view.kind !== 'open' ? view : undefined);
  const again = !!said && canLookAgain(said);
  const forget = (
    <form action={forgetStaffInvite}>
      <button type="submit" disabled={busy} data-testid="invite-forget">{t('invite.forget', locale)}</button>
    </form>
  );
  if (asking) {
    return (
      <div className="card">
        <p role="status">{t('invite.loading', locale)}</p>
        <div className="row">{forget}</div>
      </div>
    );
  }
  return (
    <div className="card">
      {said ? (
        <p role="status" data-testid="invite-message">{t(messageKeyOf(said), locale)}</p>
      ) : view ? null : (
        <p>{t('invite.none', locale)}</p>
      )}
      {canAccept(view, outcome) ? (
        <>
          <p>{t('invite.from', locale)}</p>
          <p><bdi data-testid="invite-institution" style={{ fontWeight: 'var(--font-weight-semibold)', overflowWrap: 'anywhere' }}>{view.institutionName}</bdi></p>
          <p>{t('invite.role', locale, { role: t(roleKey(view.role), locale) })}</p>
          <p>{t('invite.until', locale, { date: new Date(view.expiresAt).toLocaleString(intlLocale(locale), { timeZone: 'Asia/Jerusalem', dateStyle: 'medium', timeStyle: 'short' }) })}</p>
          <p>{t('invite.intro', locale)}</p>
          {institution ? <p className="muted">{t('invite.signedInAt', locale, { institution })}</p> : null}
          <div className="row">
            <button className="primary" type="button" disabled={busy} onClick={() => void accept(view.shown)} data-testid="invite-accept">{t('invite.accept', locale)}</button>
            {forget}
          </div>
          <p className="muted">{t('invite.forget.hint', locale)}</p>
        </>
      ) : again ? (
        <div className="row">
          <button className="primary" type="button" onClick={() => { setAsking(true); void look(); }} data-testid="invite-again">{t('invite.again', locale)}</button>
          {forget}
        </div>
      ) : said?.kind === 'joined' || said?.kind === 'signed_out' ? (
        <p><a href="/sign-in" data-testid="invite-sign-in">{t('invite.signIn', locale)}</a></p>
      ) : (
        <p><a href="/" data-testid="invite-home">{t('invite.home', locale)}</a></p>
      )}
    </div>
  );
}
