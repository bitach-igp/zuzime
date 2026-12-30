'use client';
// I06's "Per-diem account" card (T-1806): passkey step-up, then one call, one line for the answer. `state` is what the API says of the account and
// its card (T-2306). The decisions live in src/per-diem.ts.
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { t, type Locale } from '../../../src/i18n.ts';
import { accountAfter, buttonOf, lineOf, pressFor, settled, stateLine, type PerDiemAnswer, type PerDiemState, type Press } from '../../../src/per-diem.ts';
import { passkeyStepUp } from '../../step-up-flow.ts';
import { openPerDiem } from './actions.ts';

const NO_ACCOUNT: PerDiemState = { account: 'none', card: 'none' };

export function PerDiem({ locale, memberId, state = NO_ACCOUNT }: { locale: Locale; memberId: string; state?: PerDiemState }) {
  const router = useRouter();
  const [press, setPress] = useState<Press | undefined>();
  const [answer, setAnswer] = useState<PerDiemAnswer | undefined>();
  const [busy, setBusy] = useState(false);
  if (answer?.kind === 'hidden') return null;
  const line = answer ? lineOf(answer, locale) : undefined;
  const account = accountAfter(state.account, answer);
  const button = buttonOf(account);
  // The answer's own line already says these; any other answer leaves the state's words beside it.
  const said = answer !== undefined && accountAfter('none', answer) !== 'none';
  const words = said ? undefined : stateLine(account, locale);
  // An unknown outcome stands, with its key, until the API says what happened: neither "try again", "sign in again" nor a refusal made here replaces it.
  const show = (a: PerDiemAnswer, fromApi: boolean) => {
    if (answer?.kind === 'unknown' && (!fromApi || a.kind === 'retry' || a.kind === 'signed_out')) return;
    setAnswer(a);
    if (!settled(a)) return;
    setPress(undefined);
    // The page is read again: an earlier attempt may still have no outcome after a refusal, and an open account may have its card.
    router.refresh();
  };
  const open = async () => {
    setBusy(true);
    const p = pressFor(press, memberId, () => crypto.randomUUID());
    setPress(p);
    let ended = false;
    const passed = await passkeyStepUp(() => (ended = true)).catch(() => false);
    if (!passed) {
      show({ kind: ended ? 'signed_out' : 'retry' }, false);
      setBusy(false);
      return;
    }
    try {
      const r = await openPerDiem(memberId, p.key);
      show(r.ok ? r.value : { kind: r.code === 'UNAUTHENTICATED' ? 'signed_out' : r.code === 'FORBIDDEN' ? 'gone' : 'retry' }, r.ok);
    } catch {
      show({ kind: 'unknown' }, false);
    }
    setBusy(false);
  };
  return (
    <div className="card" data-testid="student-per-diem">
      <h2>{t('perDiem.title', locale)}</h2>
      {words ? <p role="status" data-testid="per-diem-state">{words}</p> : null}
      {state.account === 'open' ? <p data-testid="per-diem-card">{t(`perDiem.card.${state.card}`, locale)}</p> : null}
      {button ? (
        <button type="button" onClick={open} disabled={busy} data-testid="per-diem-open">
          {t(button === 'open' ? (busy ? 'perDiem.opening' : 'perDiem.open') : busy ? 'perDiem.checking' : 'perDiem.check', locale)}
        </button>
      ) : null}
      {line ? (
        <p role={line.error ? 'alert' : 'status'} className={line.error ? 'error' : undefined} data-testid="per-diem-line">{line.text}</p>
      ) : null}
    </div>
  );
}
