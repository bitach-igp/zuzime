'use client';
// The invite code, shown once (T-1496, ADR-020 section 5). The approve's answer reaches the page as an event from the step-up prompt and lives in this
// component's state only: not in a URL, a cookie, storage or a log. Done, a reload or leaving the page drops it, and the API never repeats it.
import { useEffect, useState } from 'react';
import { codeCopy } from '../../src/team/view.ts';
import { isInviteCodeShown, ONE_SHOT_EVENT, type InviteCodeShown } from '../../src/ui/one-shot.ts';

export function InviteCode() {
  const [shown, setShown] = useState<InviteCodeShown | undefined>();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const on = (event: Event) => {
      const detail: unknown = (event as CustomEvent).detail;
      if (isInviteCodeShown(detail)) setShown(detail);
    };
    window.addEventListener(ONE_SHOT_EVENT, on);
    return () => window.removeEventListener(ONE_SHOT_EVENT, on);
  }, []);
  if (!shown) return null;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shown.code);
      setCopied(true);
    } catch {
      setCopied(false); // no clipboard: the code is on screen to read out
    }
  };
  return (
    <section className="card" role="status" aria-label="Invite code" data-testid="invite-code-card">
      <h2>{shown.change === 'reenrol' ? 'Re-enrolment code' : 'Invite code'}</h2>
      <p>{codeCopy(shown.hours)}</p>
      <p>
        <code data-testid="invite-code">{shown.code}</code>
      </p>
      <p className="muted">It is not shown again. If it is lost, propose a re-enrolment to issue a new one.</p>
      <p>
        <button type="button" onClick={() => void copy()}>
          {copied ? 'Copied' : 'Copy code'}
        </button>{' '}
        <button type="button" className="primary" onClick={() => window.location.reload()}>
          Done
        </button>
      </p>
    </section>
  );
}
