'use client';
// I06's "Send money to this account" card (T-2307): an amount in dollars, one passkey, one line for the outcome. The decisions live in
// src/fund-member.ts. After a payment the amount is empty, so the button is off until one is typed.
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toWire } from '@zuz/domain';
import { fmt } from '../../../src/allowances.ts';
import { checkAmount, FUND_LINE, fundMember, isOpen, newPayment, type FundDeps, type FundView } from '../../../src/fund-member.ts';
import { t, type Locale } from '../../../src/i18n.ts';
import { passkeyStepUp } from '../../step-up-flow.ts';
import { createFundSchedule, readFundRun, runFundSchedule } from './actions.ts';

const depsOf = (): FundDeps => ({ stepUp: passkeyStepUp, makeSchedule: createFundSchedule, run: runFundSchedule, look: readFundRun, newKey: () => crypto.randomUUID() });

export function FundMember({ locale, memberId, memberName }: { locale: Locale; memberId: string; memberName: string }) {
  const router = useRouter();
  const [deps] = useState(depsOf);
  const [payment] = useState(newPayment);
  const [amountText, setAmountText] = useState('');
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<FundView | undefined>();
  // Read with the view: every press ends in a new one.
  const open = view !== undefined && isOpen(payment);
  const typed = checkAmount(amountText);
  const send = async () => {
    setBusy(true);
    const v = await fundMember(deps, payment, { memberId, name: t('fundMember.schedule', locale, { name: memberName }), amountText });
    setView(v);
    setBusy(false);
    if (!('amount' in v)) return;
    setAmountText('');
    router.refresh();
  };
  const good = view?.kind === 'paid' || view?.kind === 'on_its_way' || view?.kind === 'waiting';
  return (
    <div className="card" data-testid="fund-member">
      <h2>{t('fundMember.title', locale)}</h2>
      <p className="muted">{t('fundMember.from', locale)}</p>
      <label style={{ display: 'block', marginBottom: 8 }}>
        {t('fundMember.amount', locale)}
        <br />
        <input value={amountText} disabled={busy || open} onChange={(e) => { setAmountText(e.target.value); setView(undefined); }} inputMode="decimal" dir="ltr" autoComplete="off" data-testid="fund-amount" />
      </label>
      <button className="primary" type="button" disabled={busy || amountText.trim() === ''} onClick={() => void send()} data-testid="fund-send">
        {busy ? t('fundMember.sending', locale) : open ? t('fundMember.check', locale) : typed.ok ? t('fundMember.send', locale, { amount: fmt(toWire(typed.amount), locale) }) : t('fundMember.sendEmpty', locale)}
      </button>
      {view ? (
        <p role={good ? 'status' : 'alert'} className={good ? undefined : 'error'} data-testid="fund-line">
          {t(FUND_LINE[view.kind === 'invalid' ? view.problem : view.kind], locale, 'amount' in view ? { amount: fmt(toWire(view.amount), locale) } : {})}
        </p>
      ) : null}
      {view?.kind === 'waiting' || view?.kind === 'unknown' ? <p><a href="/allowances" data-testid="fund-allowances">{t('allowances.title', locale)}</a></p> : null}
    </div>
  );
}
