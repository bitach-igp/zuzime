'use client';
// I06's "Send money to this account" card (T-2307): an amount in dollars, one passkey, one line for the outcome. The decisions live in
// src/fund-member.ts. After a payment the amount is empty, so the button is off until one is typed. A payment with no outcome is kept in this
// browser (T-2384): the card is off until that record is read, and opens with the payment's amount closed.
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { toWire } from '@zuz/domain';
import { fmt } from '../../../src/allowances.ts';
import { fundStore } from '../../../src/fund-member-store.ts';
import { checkAmount, FUND_LINE, fundMember, isOpen, newPayment, openAmount, recall, typedAmount, type FundDeps, type FundView } from '../../../src/fund-member.ts';
import { t, type Locale } from '../../../src/i18n.ts';
import { passkeyStepUp } from '../../step-up-flow.ts';
import { createFundSchedule, readFundRun, runFundSchedule } from './actions.ts';

const depsOf = (institutionId: string, memberId: string): FundDeps => ({ stepUp: passkeyStepUp, makeSchedule: createFundSchedule, run: runFundSchedule, look: readFundRun, newKey: () => crypto.randomUUID(), store: fundStore(institutionId, memberId) });

export function FundMember({ locale, institutionId, memberId, memberName }: { locale: Locale; institutionId: string; memberId: string; memberName: string }) {
  const router = useRouter();
  const [deps] = useState(() => depsOf(institutionId, memberId));
  const [payment] = useState(newPayment);
  const [read, setRead] = useState(false);
  const [amountText, setAmountText] = useState('');
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<FundView | undefined>();
  // The browser's record is there only once the page is in the browser.
  useEffect(() => {
    const found = recall(deps.store, payment, { memberId, memberName });
    const held = openAmount(payment);
    if (found === 'damaged') setView({ kind: 'unreadable' });
    else if (found === 'open' && held) {
      setAmountText(typedAmount(held));
      setView({ kind: 'unknown' });
    }
    setRead(true);
  }, [deps, payment, memberId, memberName]);
  const open = read && isOpen(payment);
  const closed = !read || view?.kind === 'unreadable';
  const typed = checkAmount(amountText);
  const send = async () => {
    setBusy(true);
    const v = await fundMember(deps, payment, { memberId, memberName, locale, amountText });
    setView(v);
    setBusy(false);
    // The open payment may be one another tab began: the amount shown is its own.
    const held = openAmount(payment);
    if (held) setAmountText((text) => { const shown = checkAmount(text); return shown.ok && shown.amount.minor === held.minor ? text : typedAmount(held); });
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
        <input value={amountText} disabled={busy || open || closed} onChange={(e) => { setAmountText(e.target.value); setView(undefined); }} inputMode="decimal" dir="ltr" autoComplete="off" data-testid="fund-amount" />
      </label>
      <button className="primary" type="button" disabled={busy || closed || amountText.trim() === ''} onClick={() => void send()} data-testid="fund-send">
        {busy ? t('fundMember.sending', locale) : open ? t('fundMember.check', locale) : typed.ok ? t('fundMember.send', locale, { amount: fmt(toWire(typed.amount), locale) }) : t('fundMember.sendEmpty', locale)}
      </button>
      {view ? (
        <p role={good ? 'status' : 'alert'} className={good ? undefined : 'error'} data-testid="fund-line">
          {t(FUND_LINE[view.kind === 'invalid' ? view.problem : view.kind], locale, 'amount' in view ? { amount: fmt(toWire(view.amount), locale) } : {})}
        </p>
      ) : null}
      {view?.kind === 'waiting' || view?.kind === 'unknown' || view?.kind === 'unreadable' || view?.kind === 'elsewhere' ? <p><a href="/allowances" data-testid="fund-allowances">{t('allowances.title', locale)}</a></p> : null}
    </div>
  );
}
