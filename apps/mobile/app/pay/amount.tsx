// M14 amount (T-1948): who it goes to, the purse to pay from, a large amount with what is available under it, and an optional note
// (member text, sent as written). Nothing is sent from this step: Continue opens the confirm sheet, and "Request it instead" opens the
// request screen with the same four values. The balance check here is a courtesy; the server's answer on confirm counts.
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import type { Currency } from '@zuz/domain';
import { AmountEntry, isAmountProblem, problemWords } from '../../src/components/AmountEntry.tsx';
import { NoteField } from '../../src/components/NoteField.tsx';
import { PersonRow } from '../../src/components/PersonRow.tsx';
import { Banner, Button, ListRow, Screen, Txt } from '../../src/components/index.ts';
import { t, useLocale, type CopyKey } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { href, useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { PerDiemNotice, usePayModel } from './index.tsx';
import { formatMoney, fromPerDiem, purseOptions, type PayModel, type PerDiemRow, type Problem } from './pay.model.ts';

const REASON = { asking: 'pay.perDiem.asking', no: 'pay.perDiem.cannotPay', failed: 'pay.perDiem.notChecked' } as const;

/** What the lookup of the name can say, as the confirm sheet shows it. Typing clears the model's copy, so the screen keeps its own. */
const ABOUT_PERSON: readonly CopyKey[] = ['pay.confirm.recipientGone', 'pay.confirm.unverified'];

export default function AmountScreen() {
  return <AmountView model={usePayModel()} />;
}

export function AmountView({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  const th = useTheme();
  const [person, setPerson] = useState<Problem>();
  useEffect(() => {
    let left = false;
    setPerson(undefined);
    void model.load();
    void model.loadPerDiems();
    void Promise.resolve(model.resolveRecipient()).then(() => {
      const e = model.store.get().error;
      if (!left && e && ABOUT_PERSON.includes(e.key)) setPerson(e);
    });
    return () => void (left = true);
  }, [model]);
  const purses = purseOptions(s.accounts);
  const spoken = (amount: string) => t('pay.amount.purseAvailable', locale, { available: `\u2068${amount}\u2069` });
  const of = (currency: Currency) => purses.find((p) => p.currency === currency)?.available ?? { minor: 0n, currency };
  // Dollars first, as the design has them. The currency of the address is offered too when the member holds only the other one,
  // or there would be no way off it.
  const offered = (['USD', 'ILS'] as const)
    .filter((c) => purses.some((p) => p.currency === c) || (purses.length > 0 && c === s.currency))
    .map((c) => ({ currency: c, spoken: `${t(c === 'USD' ? 'pay.amount.dollars' : 'pay.amount.shekels', locale)}, ${spoken(formatMoney(of(c), locale))}` }));
  // With a per-diem, what pays is a list; without one, the step is as it was.
  const accounts: PerDiemRow[] = s.perDiems ?? [];
  // A per-diem in the address is shown as the source whether or not the list can be read: what is shown is what pays.
  const account = fromPerDiem(s);
  const chosen = account ? accounts.find((a) => a.enrolmentId.toLowerCase() === s.source!.toLowerCase()) : undefined;
  const listed = account || accounts.length > 0;
  const unusable = account && chosen?.reach !== 'yes';
  const unchosen = listed && s.source === undefined;
  // While the list is being read nothing is known to choose from yet.
  const unread = s.perDiemList === 'loading' && s.source === undefined;
  const amountError = s.error && isAmountProblem(s.error.key) ? s.error : undefined;
  const otherError = amountError ? person : (s.error ?? person);
  const empty = !s.amountText.trim();
  // Nothing on the screen changes under a write that is out.
  const unlessOut =
    <A,>(change: (a: A) => void) =>
    (a: A) => {
      if (!model.store.get().busy) change(a);
    };
  const requestInstead = () => router.push(href('/pay/request', { to: s.recipient.trim(), amount: s.amountText, currency: s.currency, ...(s.note ? { note: s.note } : {}), flow: s.flow }));
  return (
    <Screen fill title={t('pay.amount.title', locale)} testID="screen-pay-amount">
      <PerDiemNotice model={model} />
      {otherError ? <Banner tone="danger" body={problemWords(otherError, locale)} testID="amount-problem" /> : null}
      {s.unanswered ? <Banner tone="warning" body={t('pay.amount.unanswered', locale)} testID="amount-unanswered" /> : null}
      {s.unchecked ? <Banner tone="warning" body={t('pay.unchecked', locale)} testID="amount-unchecked" /> : null}
      <PersonRow name={s.recipientName} onChange={s.busy ? undefined : () => router.push('/pay/recipient')} testID="amount-person" changeTestID="amount-change" />
      <View style={{ flexGrow: 1, justifyContent: 'center', paddingVertical: th.space[3] }}>
        <AmountEntry
          currency={s.currency}
          value={s.amountText}
          onChangeText={model.setAmount}
          locked={s.busy}
          purses={listed ? [] : offered}
          onCurrency={model.setCurrency}
          groupLabel={t('pay.amount.purse', locale)}
          testPrefix="amount"
          testID="amount-input"
          note={s.mode === 'ready' && !fromPerDiem(s) && !unchosen ? spoken(formatMoney(of(s.currency), locale)) : undefined}
          problem={amountError ? problemWords(amountError, locale) : undefined}
          problemTestID="amount-error"
          autoFocus
        />
        {listed ? (
          <View testID="amount-sources">
            <Txt variant="caption" tone="secondary">
              {t('pay.amount.purse', locale)}
            </Txt>
            {(account && !chosen) || accounts.some((a) => a.reach === 'failed') ? (
              <View style={{ gap: th.space[2], paddingVertical: th.space[2] }}>
                {account && !chosen ? (
                  s.perDiemList === 'failed' ? (
                    <Banner tone="warning" body={t('pay.perDiem.listFailed', locale)} testID="amount-source-failed" />
                  ) : s.perDiemList === 'ready' ? (
                    <Banner tone="warning" body={t('pay.perDiem.gone', locale)} testID="amount-source-gone" />
                  ) : (
                    <Txt tone="secondary">{t('pay.perDiem.asking', locale)}</Txt>
                  )
                ) : null}
                {s.perDiemList === 'failed' || accounts.some((a) => a.reach === 'failed') ? <Button label={t('pay.perDiem.retry', locale)} variant="secondary" onPress={() => void model.loadPerDiems()} testID="amount-source-retry" /> : null}
              </View>
            ) : null}
            {accounts.map((a) => {
              const reason = a.reach === 'yes' ? undefined : t(REASON[a.reach], locale);
              const off = a.reach !== 'yes' || s.busy;
              return <ListRow key={a.enrolmentId} title={t('pay.perDiem.row', locale, { institution: `\u2068${a.institutionName}\u2069` })} {...(reason ? { subtitle: reason } : {})} icon={{ name: 'landmark', tint: 'blue' }} selected={chosen === a} accessibilityState={{ disabled: off }} {...(off ? {} : { onPress: () => model.setSource(a.enrolmentId) })} testID={`amount-source-${a.enrolmentId}`} />;
            })}
            {purses.map((p) => (
              <ListRow key={p.currency} title={t(p.currency === 'USD' ? 'pay.amount.dollars' : 'pay.amount.shekels', locale)} value={spoken(formatMoney(p.available, locale))} icon={{ name: 'credit-card', tint: 'green' }} selected={s.source === 'purse' && s.currency === p.currency} accessibilityState={{ disabled: s.busy }} {...(s.busy ? {} : { onPress: () => model.setCurrency(p.currency) })} testID={`amount-purse-${p.currency}`} />
            ))}
          </View>
        ) : null}
      </View>
      <NoteField value={s.note} onChangeText={unlessOut(model.setNote)} editable={!s.busy} testID="amount-note" />
      <View style={{ gap: th.space[3] }}>
        <Button label={t('common.continue', locale)} onPress={model.goConfirm} disabled={empty || unchosen || unread || unusable} testID="amount-continue" />
        <Button label={t('pay.amount.requestInstead', locale)} variant="secondary" onPress={requestInstead} disabled={empty} testID="amount-request" />
      </View>
    </Screen>
  );
}
