// M16 request: ask a member for a sum, payable for 14 days. T-1948: a member from the address is shown by name in place of the field,
// and the amount is the large one of the send step, with the currency control. It sends on its own button only.
import { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { AmountEntry, isAmountProblem, problemWords } from '../../src/components/AmountEntry.tsx';
import { PersonRow } from '../../src/components/PersonRow.tsx';
import { Banner, Button, Screen, TextField } from '../../src/components/index.ts';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { usePayModel } from './index.tsx';
import { isMemberId, purseOptions, type PayModel } from './pay.model.ts';
import { useRequestLinksOn } from './request-link.tsx';

export default function RequestScreen() {
  return <RequestView model={usePayModel()} />;
}

export function RequestView({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  const th = useTheme();
  // From what the screen opened with: an id typed into the field does not take the field away.
  const given = useMemo(() => isMemberId(model.store.get().recipient), [model]);
  // Shown only once the API answers for request links (T-1136): FEATURE_OFF, an error or no answer yet leave it hidden.
  const linksOn = useRequestLinksOn();
  const leave = useFlowEnd(s.sent ? { href: FLOW_HOME } : {});
  useStore(model.asks);
  useEffect(() => model.attach('request'), [model]);
  // With an amount on the screen the currency is the member's to change: reading the purses must not change it under them.
  const keepCurrency = () => model.setCurrency(model.store.get().currency);
  useEffect(() => {
    if (model.store.get().amountText) keepCurrency();
    void model.load();
    if (given) void model.resolveRecipient();
  }, [model]);
  const setAmount = (text: string) => {
    if (model.store.get().mode !== 'ready') keepCurrency();
    model.setAmount(text);
  };
  const held = purseOptions(s.accounts);
  // The currency of the screen is offered too when the member holds only the other one, or there would be no way off it.
  const purses = (['USD', 'ILS'] as const).filter((c) => held.some((p) => p.currency === c) || (held.length > 0 && c === s.currency)).map((currency) => ({ currency }));
  const amountError = s.error && isAmountProblem(s.error.key) ? s.error : undefined;
  const landed = !s.sent && model.landed('request');
  const unanswered = !s.busy && !s.sent && model.unanswered('request');
  const toInbox = { label: t('pay.ask.check', locale), onPress: () => router.push('/pay/inbox') };
  return (
    <Screen fill writing={s.busy} title={t('pay.request.title', locale)} testID="screen-pay-request" footer={s.sent ? <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" /> : <Button label={t('pay.request.action', locale)} onPress={() => void model.request()} loading={s.busy} disabled={!s.recipient.trim() || !s.amountText.trim()} testID="request-send" />}>
      {s.error && !amountError ? <Banner tone="danger" body={problemWords(s.error, locale)} {...(s.error.key.startsWith('pay.ask.') ? { action: toInbox } : {})} testID="request-error" /> : null}
      {landed ? <Banner tone="warning" body={t('pay.ask.landed.request', locale)} action={toInbox} testID="request-landed" /> : null}
      {unanswered ? <Banner tone={s.heldBack ? 'warning' : 'info'} body={t(model.sameAsk('request') ? 'pay.ask.unanswered' : 'pay.ask.unanswered.other', locale)} action={toInbox} testID="request-unanswered" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice.key, locale, s.notice.vars)} testID="request-notice" /> : null}
      {given ? (
        <PersonRow name={s.recipientName} onChange={s.busy || s.sent ? undefined : () => router.push('/pay/request')} testID="request-person" changeTestID="request-change" />
      ) : (
        <TextField label={t('pay.recipient.label', locale)} value={s.recipient} onChangeText={model.setRecipient} autoCapitalize="none" autoCorrect={false} testID="request-recipient" />
      )}
      <View style={{ flexGrow: 1, justifyContent: 'center', paddingVertical: th.space[3] }}>
        <AmountEntry
          currency={s.currency}
          value={s.amountText}
          onChangeText={setAmount}
          purses={purses}
          onCurrency={model.setCurrency}
          groupLabel={t('pay.request.currency', locale)}
          testPrefix="request"
          testID="request-amount"
          problem={amountError ? problemWords(amountError, locale) : undefined}
          problemTestID="request-error"
          autoFocus={given}
        />
      </View>
      {linksOn ? <Button label={t('pay.link.action', locale)} variant="secondary" onPress={() => router.push('/pay/request-link')} testID="request-link-open" /> : null}
      <TextField label={t('pay.amount.note', locale)} value={s.note} onChangeText={model.setNote} maxLength={140} testID="request-note" />
    </Screen>
  );
}
