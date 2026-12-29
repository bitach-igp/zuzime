'use client';
// The console's step-up prompt (T-1495, REQ-AUTH-006). Every POST form on a page goes through here: the form is sent with fetch; when the API
// asks for a fresh step-up (401 STEP_UP_REQUIRED from `withStepUpRoute`) the passkey ceremony runs ONCE and the SAME form data (so the same
// idempotency key) is sent ONCE more. A cancelled ceremony or a second refusal says so in neutral words and sends nothing else. A page loaded
// with `?error=STEP_UP_REQUIRED` (a plain form post that was redirected) offers the ceremony so the next submit goes through. A one-shot answer
// (header `x-zuz-one-shot`, the invite code of T-1496) is handed to the page as an event and never reloaded, redirected or stored. A send with
// no answer, a 5xx, or an error answer with no `detail` or `code` says that the outcome is not known (T-2109). A 5xx that the action marked
// shows its own words about that (T-2212).
import { useEffect, useState } from 'react';
import { passkeyStepUp } from '../src/auth/passkey.ts';
import { isInviteCodeShown, ONE_SHOT_EVENT, ONE_SHOT_HEADER, ONE_SHOT_LOST_COPY } from '../src/ui/one-shot.ts';
import { dropKeptNotes } from './ops/[caseId]/KeepNote.tsx';
import { STEP_UP_CANCELLED_COPY, STEP_UP_CONFIRMED_COPY, STEP_UP_ERROR, STEP_UP_FAILED_COPY, STEP_UP_NEEDED_COPY, STEP_UP_PROMPT_HEADER, STEP_UP_UNKNOWN_COPY, UNKNOWN_WORDS_HEADER } from '../src/ui/step-up-copy.ts';

const asksForStepUp = async (res: Response): Promise<boolean> => {
  if (res.status !== 401) return false;
  const body = (await res.clone().json().catch(() => ({}))) as { code?: unknown };
  return body.code === STEP_UP_ERROR;
};

// A control takes the place of the form property that shares its name (`action`, `method`, `getAttribute`), so attributes are read through Element (T-2029).
const formAttribute = (form: HTMLFormElement, name: string): string => Element.prototype.getAttribute.call(form, name) ?? '';

export function StepUpPrompt() {
  const [message, setMessage] = useState<string | undefined>();
  const [offer, setOffer] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('error') === STEP_UP_ERROR) {
      setMessage(STEP_UP_NEEDED_COPY);
      setOffer(true);
    }
    const onSubmit = (event: Event) => {
      const form = event.target;
      if (!(form instanceof HTMLFormElement) || event.defaultPrevented) return;
      if (formAttribute(form, 'method').toLowerCase() !== 'post') return;
      const action = new URL(formAttribute(form, 'action'), window.location.href); // no attribute: the current page
      if (action.pathname === '/auth/sign-out') dropKeptNotes(); // the next person on this tab starts without them (T-2001)
      if (action.origin !== window.location.origin || action.pathname.startsWith('/auth/')) return;
      event.preventDefault();
      const submitter = (event as SubmitEvent).submitter;
      // The pressed control travels with the form: a submit <button> or an <input type="submit"> of this form (T-1628).
      const pressed = (submitter instanceof HTMLButtonElement && submitter.type === 'submit') || (submitter instanceof HTMLInputElement && submitter.type === 'submit') ? submitter : undefined;
      const send = () => {
        const body = pressed && pressed.form === form ? new FormData(form, pressed) : new FormData(form);
        return fetch(action.href, { method: 'POST', body, headers: { [STEP_UP_PROMPT_HEADER]: '1' }, credentials: 'same-origin' });
      };
      void (async () => {
        setBusy(true);
        setMessage(undefined);
        try {
          let res = await send();
          if (await asksForStepUp(res)) {
            // The first send was refused, so a passkey step that does not finish, or throws, leaves nothing sent on.
            if (!(await passkeyStepUp().catch(() => false))) return setMessage(STEP_UP_CANCELLED_COPY);
            res = await send(); // once: the same entries, so the same idempotency key
            if (await asksForStepUp(res)) return setMessage(STEP_UP_FAILED_COPY);
          }
          // An answer that must be shown once (the invite code, T-1496) goes to the page's one-shot display in memory: no reload, no redirect, nothing kept.
          if (res.ok && res.headers.get(ONE_SHOT_HEADER)) {
            const shown: unknown = await res.json().catch(() => undefined);
            if (!isInviteCodeShown(shown)) return setMessage(ONE_SHOT_LOST_COPY);
            return void window.dispatchEvent(new CustomEvent(ONE_SHOT_EVENT, { detail: shown }));
          }
          if (res.redirected) return window.location.assign(res.url);
          if (res.ok) return window.location.reload();
          // A 5xx leaves the outcome unknown whatever its body says, so its body is read only when the action marked its words.
          const unread = res.status >= 500 && !res.headers.get(UNKNOWN_WORDS_HEADER);
          const problem = (unread ? {} : await res.json().catch(() => ({}))) as { code?: string; detail?: string };
          setMessage(problem.detail || problem.code || STEP_UP_UNKNOWN_COPY);
        } catch {
          setMessage(STEP_UP_UNKNOWN_COPY);
        } finally {
          setBusy(false);
        }
      })();
    };
    document.addEventListener('submit', onSubmit);
    return () => document.removeEventListener('submit', onSubmit);
  }, []);

  const confirm = async () => {
    setBusy(true);
    try {
      const ok = await passkeyStepUp().catch(() => false);
      setMessage(ok ? STEP_UP_CONFIRMED_COPY : STEP_UP_CANCELLED_COPY);
      if (ok) setOffer(false);
    } finally {
      setBusy(false);
    }
  };

  if (!message) return null;
  return (
    <p role="alert" data-testid="step-up-message">
      <span className="tag red">{message}</span>
      {offer ? (
        <>
          {' '}
          <button type="button" onClick={() => void confirm()} disabled={busy} data-testid="step-up-confirm">
            Confirm with passkey
          </button>
        </>
      ) : null}
    </p>
  );
}
