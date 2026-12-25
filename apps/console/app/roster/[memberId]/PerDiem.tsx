'use client';
// I06's "Per-diem account" card (T-1806): passkey step-up, then one call, one line for the answer. The decisions live in src/per-diem.ts.
import { useState } from 'react';
import { t, type Locale } from '../../../src/i18n.ts';
import { lineOf, pressFor, settled, type PerDiemAnswer, type Press } from '../../../src/per-diem.ts';
import { passkeyStepUp } from '../../step-up-flow.ts';
import { openPerDiem } from './actions.ts';

export function PerDiem({ locale, memberId }: { locale: Locale; memberId: string }) {
  const [press, setPress] = useState<Press | undefined>();
  const [answer, setAnswer] = useState<PerDiemAnswer | undefined>();
  const [busy, setBusy] = useState(false);
  if (answer?.kind === 'hidden') return null;
  const line = answer ? lineOf(answer, locale) : undefined;
  // An unknown outcome stands, with its key, until the API says what happened: neither "try again", "sign in again" nor a refusal made here replaces it.
  const show = (a: PerDiemAnswer, fromApi: boolean) => {
    if (answer?.kind === 'unknown' && (!fromApi || a.kind === 'retry' || a.kind === 'signed_out')) return;
    setAnswer(a);
    if (settled(a)) setPress(undefined);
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
      <button type="button" onClick={open} disabled={busy} data-testid="per-diem-open">
        {busy ? t('perDiem.opening', locale) : t('perDiem.open', locale)}
      </button>
      {line ? (
        <p role={line.error ? 'alert' : 'status'} className={line.error ? 'error' : undefined} data-testid="per-diem-line">{line.text}</p>
      ) : null}
    </div>
  );
}
