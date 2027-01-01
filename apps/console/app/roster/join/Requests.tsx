'use client';
// The join requests and what staff do with one (T-2082). The decisions live in src/join.ts. Names are text people typed, shown as text. A
// new link is held as AddBeneficiary holds the first: in this component's state, gone when the page is hidden. T-2301: where the phone has an
// account already, the person can be let in with an invite link; an invited one can get a new link.
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { t, type Locale } from '../../../src/i18n.ts';
import { decide, endOf, inOrder, openingLine, opensAgain, pressApprove, pressInvite, REASONS, wordsOf, type Act, type Added, type Approval, type ApproveDeps, type InviteDeps, type Invited, type Reason, type Row, type Why } from '../../../src/join.ts';
import type { Kept } from '../../../src/keyed.ts';
import { passkeyStepUp } from '../../step-up-flow.ts';
import { openPerDiem } from '../[memberId]/actions.ts';
import { approveJoin, inviteJoin, refuseJoin, renewLink } from './actions.ts';

const newKey = () => crypto.randomUUID();
const deps: ApproveDeps & InviteDeps = {
  newKey,
  stepUp: async () => {
    let ended = false;
    const passed = await passkeyStepUp(() => (ended = true)).catch(() => false);
    return passed ? 'passed' : ended ? 'signed_out' : 'cancelled';
  },
  approve: (requestId, key) => approveJoin(requestId, key),
  open: (memberId, key) => openPerDiem(memberId, key),
  invite: (requestId, key) => inviteJoin(requestId, key),
};

/** One act at a time on the whole list: the step-up is the browser's, not a request's. */
type Run = (row: Row, act: () => Promise<void>) => Promise<void>;

/** `rows` is undefined when the list could not be read. */
export function Requests({ rows, locale, perDiem }: { rows: Row[] | undefined; locale: Locale; perDiem: boolean }) {
  const [busy, setBusy] = useState(false);
  // The page is read again under us (a step-up sets a cookie), without what was just decided: a request that was acted on stays, with its answer.
  const [held, setHeld] = useState<readonly Row[]>([]);
  const running = useRef(false);
  const run: Run = async (row, act) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setHeld((h) => [...h.filter((x) => x.id !== row.id), row]);
    await act();
    running.current = false;
    setBusy(false);
  };
  const now = rows ?? [];
  const all = inOrder([...now, ...held.filter((h) => !now.some((r) => r.id === h.id))]);
  return (
    <section>
      <h2>{t('join.requests.title', locale)}</h2>
      <p className="muted">{t('join.requests.intro', locale)}</p>
      {rows ? null : <p role="status" data-testid="requests-unavailable">{t('dash.unavailable', locale)}</p>}
      {rows && all.length === 0 ? <p className="muted" data-testid="requests-none">{t('join.requests.none', locale)}</p> : null}
      {all.map((r) => <Request key={r.id} row={r} locale={locale} perDiem={perDiem} busy={busy} run={run} />)}
    </section>
  );
}

function Request({ row, locale, perDiem, busy, run }: { row: Row; locale: Locale; perDiem: boolean; busy: boolean; run: Run }) {
  const kept = useRef<Kept>(new Map());
  const [approval, setApproval] = useState<Approval | undefined>();
  const [approving, setApproving] = useState(false);
  const [refusing, setRefusing] = useState(false);
  const [reason, setReason] = useState<Reason | ''>('');
  const [refused, setRefused] = useState<'done' | Why | undefined>();
  const [renewed, setRenewed] = useState<Added | Why | undefined>();
  const [asked, setAsked] = useState<Invited | undefined>();
  // Once invited it stays so here, whatever the next press answers.
  const [joining, setJoining] = useState(false);

  const approve = () =>
    run(row, async () => {
      setApproving(true);
      setApproval(await pressApprove(deps, kept.current, row, approval, perDiem));
      setApproving(false);
    });
  const refuse = (why: Reason) =>
    run(row, async () => {
      const a = await decide(kept.current, `refuse:${why}`, newKey, (key) => refuseJoin(row.id, why, key));
      setRefused(a.kind === 'done' ? 'done' : a.why);
    });
  const renew = () =>
    run(row, async () => {
      setRenewed(undefined);
      const a = await decide(kept.current, 'renew', newKey, (key) => renewLink(row.id, key));
      setRenewed(a.kind === 'done' ? a.value : a.why);
    });

  const invite = () =>
    run(row, async () => {
      const a = await pressInvite(deps, kept.current, row.id, asked);
      if (typeof a === 'object') setJoining(true);
      setAsked(a);
    });

  const typed = <p>{t('join.requests.typed', locale)} <bdi>{row.name}</bdi></p>;
  if (refused === 'done') {
    return (
      <div className="card" data-testid="request">
        {typed}
        <p role="status" data-testid="request-refused">{t('join.refused', locale)}</p>
      </div>
    );
  }
  if (approval?.approval === 'approved') {
    const { opening } = approval;
    const line = openingLine(opening, locale);
    return (
      <div className="card" data-testid="request">
        {typed}
        <p role="status" data-testid="request-approved">{t('join.approved', locale)}</p>
        <p role={line.error ? 'alert' : 'status'} className={line.error ? 'error' : undefined} data-testid="request-opening">{line.text}</p>
        {opensAgain(opening) ? <button type="button" disabled={busy} onClick={() => void approve()} data-testid="request-open">{t(approving ? 'perDiem.opening' : 'perDiem.open', locale)}</button> : null}
        {line.error ? <p><a href={`/roster/${row.memberId}`} data-testid="request-member">{t('join.approved.member', locale)}</a></p> : null}
      </div>
    );
  }
  const inviteLine = typeof asked === 'string' ? wordsOf('invite', asked, locale) : asked && !asked.url ? t('join.renew.replay', locale) : undefined;
  if (row.invited || joining) {
    return (
      <div className="card" data-testid="request">
        {typed}
        <p role="status" data-testid="request-invited">{t('join.invited', locale)}</p>
        {joining ? null : <p className="muted">{t('join.until', locale, { time: row.time })}</p>}
        {typeof asked === 'object' && asked.url ? <NewLink url={asked.url} expiresAt={asked.expiresAt} ready={t('join.invite.ready', locale)} locale={locale} gone={() => setAsked(undefined)} /> : null}
        <p className="muted">{t('join.renew.what', locale)}</p>
        <button type="button" disabled={busy} onClick={() => void invite()} data-testid="request-invite-again">{t('join.renew', locale)}</button>
        {inviteLine ? <p role="alert" className="error" data-testid="request-line">{inviteLine}</p> : null}
      </div>
    );
  }
  const lines: { act: Act; text: string }[] = [
    ...(approval ? [{ act: 'approve' as const, text: wordsOf('approve', approval.approval, locale) }] : []),
    ...(refused ? [{ act: 'refuse' as const, text: wordsOf('refuse', refused, locale) }] : []),
    ...(typeof renewed === 'string' ? [{ act: 'renew' as const, text: wordsOf('renew', renewed, locale) }] : renewed && !renewed.url ? [{ act: 'renew' as const, text: t('join.renew.replay', locale) }] : []),
    ...(inviteLine ? [{ act: 'invite' as const, text: inviteLine }] : []),
  ];
  return (
    <div className="card" data-testid="request">
      {typed}
      {row.given ? (
        <>
          <p>{t('join.requests.given', locale)} <bdi>{row.given.name}</bdi></p>
          <p>{t('join.requests.category', locale)} {t(`join.category.${row.given.category}`, locale)} · {t('join.requests.phone', locale)} <span dir="ltr">{row.given.phoneLast4}</span></p>
          <p className="muted">{t('join.requests.sent', locale, { time: row.time })}</p>
          <p>{t(perDiem ? 'join.approve.what' : 'join.approve.whatOff', locale)}</p>
        </>
      ) : (
        <>
          <p className="muted">{t('join.requests.open', locale)} {typeof renewed === 'object' ? null : t('join.until', locale, { time: row.time })}</p>
          <p className="muted">{t('join.renew.what', locale)}</p>
          {typeof renewed === 'object' && renewed.url ? <NewLink url={renewed.url} expiresAt={renewed.expiresAt} ready={t('join.renewed', locale)} locale={locale} gone={() => setRenewed(undefined)} /> : null}
        </>
      )}
      {refusing ? (
        <>
          <p data-testid="request-refuse-ask">{t('join.refuse.ask', locale)}</p>
          <label>
            {t('join.refuse.reason', locale)}{' '}
            <select autoFocus value={reason} disabled={busy} onChange={(e) => setReason(e.target.value as Reason | '')} data-testid="request-reason">
              <option value="">{t('join.refuse.choose', locale)}</option>
              {REASONS.map((r) => <option key={r} value={r}>{t(`join.refuse.${r}`, locale)}</option>)}
            </select>
          </label>
          <div className="row">
            <button className="primary" type="button" disabled={busy || reason === ''} onClick={() => { if (reason) void refuse(reason); }} data-testid="request-refuse-yes">{t('join.refuse.yes', locale)}</button>
            <button type="button" disabled={busy} onClick={() => setRefusing(false)} data-testid="request-refuse-no">{t('join.refuse.no', locale)}</button>
          </div>
        </>
      ) : (
        <div className="row">
          {row.waiting ? (
            <button className="primary" type="button" disabled={busy} onClick={() => void approve()} data-testid="request-approve">{t(approving ? 'join.approving' : 'join.approve', locale)}</button>
          ) : (
            <button type="button" disabled={busy} onClick={() => void renew()} data-testid="request-renew">{t('join.renew', locale)}</button>
          )}
          <button type="button" disabled={busy} onClick={() => setRefusing(true)} data-testid="request-refuse">{t('join.refuse', locale)}</button>
        </div>
      )}
      {lines.map(({ act, text }) => <p key={act} role="alert" className="error" data-testid="request-line">{text}</p>)}
      {approval?.approval === 'account_exists' ? <button type="button" disabled={busy} onClick={() => void invite()} data-testid="request-invite">{t('join.invite', locale)}</button> : null}
    </div>
  );
}

/** The link once, to copy, in the words of the add form. */
function NewLink({ url, expiresAt, ready, locale, gone }: { url: string; expiresAt: string; ready: string; locale: Locale; gone: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<boolean | undefined>();
  useEffect(() => {
    const leave = () => flushSync(gone);
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  });
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      field.current?.focus();
      field.current?.select();
      setCopied(false);
    }
  };
  return (
    <>
      <p role="status">{ready}</p>
      <label style={{ display: 'block' }}>
        {t('join.link', locale)}
        <br />
        <input ref={field} type="text" dir="ltr" readOnly autoComplete="off" value={url} data-testid="request-link" style={{ width: '100%' }} />
      </label>
      <p data-testid="request-link-until">{t('join.until', locale, { time: endOf(expiresAt, locale) })}</p>
      <p>{t('join.send', locale)}</p>
      <button className="primary" type="button" onClick={() => void copy()} data-testid="request-copy">{t('join.copy', locale)}</button>
      {copied === undefined ? null : <p role={copied ? 'status' : 'alert'} data-testid="request-copy-line">{t(copied ? 'join.copied' : 'join.copyFailed', locale)}</p>}
    </>
  );
}
