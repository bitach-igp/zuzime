'use client';
// Deposits' interactive half (T-0630): the pull form. The decisions (the amount, the step-up retry, keeping the
// key until the pull has a clear answer) live in src/deposits.ts; this renders them.
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { noteKey, submitPull, type Outcome, type PullDeps } from '../../src/deposits.ts';
import { t, type Locale } from '../../src/i18n.ts';
import type { Kept } from '../../src/keyed.ts';
import { passkeyStepUp } from '../step-up-flow.ts';
import * as actions from './actions.ts';

const deps: PullDeps = { create: actions.createAchPull, stepUp: passkeyStepUp, newKey: () => crypto.randomUUID() };

function Problem({ outcome, locale }: { outcome: Outcome | undefined; locale: Locale }) {
  if (!outcome || outcome.kind === 'done') return null;
  if (outcome.kind === 'invalid') return <p role="alert" className="error" data-testid="pull-problem">{t('deposits.form.problem', locale)}</p>;
  return <p role="alert" className="error" data-testid={`pull-${outcome.kind}`}>{t(noteKey(outcome), locale)}</p>;
}

export function NewPull({ locale }: { locale: Locale }) {
  const router = useRouter();
  const [amountText, setAmountText] = useState('');
  const [kept] = useState<Kept>(() => new Map());
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | undefined>();
  const submit = async () => {
    setBusy(true);
    const o = await submitPull(deps, amountText, kept);
    setBusy(false);
    setOutcome(o);
    if (o.kind === 'done') {
      setAmountText('');
      router.refresh();
    }
  };
  return (
    <div className="card">
      <label style={{ display: 'block', marginBottom: 8 }}>
        {t('deposits.form.amount', locale)}
        <br />
        <input value={amountText} onChange={(e) => setAmountText(e.target.value)} inputMode="decimal" dir="ltr" data-testid="pull-amount" style={{ width: '100%', padding: 6 }} />
      </label>
      <button className="primary" type="button" disabled={busy} onClick={() => void submit()} data-testid="pull-submit">{t('deposits.form.submit', locale)}</button>
      <Problem outcome={outcome} locale={locale} />
    </div>
  );
}
