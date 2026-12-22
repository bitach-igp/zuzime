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
  // "Try again" never replaces an unknown outcome: it stands until the API says what happened.
  const show = (a: PerDiemAnswer) => setAnswer((last) => (a.kind === 'retry' && last?.kind === 'unknown' ? last : a));
  const open = async () => {
    setBusy(true);
    const p = pressFor(press, memberId, () => crypto.randomUUID());
    setPress(p);
    const passed = await passkeyStepUp().catch(() => false);
    if (!passed) {
      show({ kind: 'retry' });
      setBusy(false);
      return;
    }
    let a: PerDiemAnswer;
    try {
      const r = await openPerDiem(memberId, p.key);
      a = r.ok ? r.value : { kind: r.code === 'FORBIDDEN' ? 'gone' : 'retry' };
    } catch {
      a = { kind: 'unknown' };
    }
    show(a);
    if (settled(a)) setPress(undefined);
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
