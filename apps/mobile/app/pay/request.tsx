// M16 request: ask a member for a sum, payable for 14 days.
import { useEffect } from 'react';
import { Banner, Button, Screen, TextField } from '../../src/components/index.ts';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { usePayModel } from './index.tsx';
import type { PayModel } from './pay.model.ts';
import { useRequestLinksOn } from './request-link.tsx';

export default function RequestScreen() {
  return <RequestView model={usePayModel()} />;
}

export function RequestView({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  // Shown only once the API answers for request links (T-1136): FEATURE_OFF, an error or no answer yet leave it hidden.
  const linksOn = useRequestLinksOn();
  const leave = useFlowEnd(s.sent ? { href: FLOW_HOME } : {});
  useStore(model.asks);
  useEffect(() => model.attach('request'), [model]);
  const landed = !s.sent && model.landed('request');
  const unmade = s.sent ? undefined : model.unmade('request');
  const unanswered = !s.busy && !s.sent && model.unanswered('request');
  const toInbox = { label: t('pay.ask.check', locale), onPress: () => router.push('/pay/inbox') };
  return (
    <Screen writing={s.busy} title={t('pay.request.title', locale)} testID="screen-pay-request" footer={s.sent ? <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" /> : <Button label={t('pay.request.action', locale)} onPress={() => void model.request()} loading={s.busy} disabled={!s.recipient.trim() || !s.amountText.trim()} testID="request-send" />}>
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} {...(s.error.key.startsWith('pay.ask.') ? { action: toInbox } : {})} testID="request-error" /> : null}
      {landed ? <Banner tone="warning" body={t('pay.ask.landed.request', locale)} action={toInbox} testID="request-landed" /> : null}
      {unmade ? <Banner tone="warning" body={t(unmade, locale)} action={toInbox} testID="request-refused" /> : null}
      {unanswered ? <Banner tone={s.heldBack ? 'warning' : 'info'} body={t(model.sameAsk('request') ? 'pay.ask.unanswered' : 'pay.ask.unanswered.other', locale)} action={toInbox} testID="request-unanswered" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice.key, locale, s.notice.vars)} testID="request-notice" /> : null}
      <TextField label={t('pay.recipient.label', locale)} value={s.recipient} onChangeText={model.setRecipient} autoCapitalize="none" autoCorrect={false} testID="request-recipient" />
      <TextField label={t('pay.amount.label', locale)} value={s.amountText} onChangeText={model.setAmount} keyboardType="decimal-pad" testID="request-amount" />
      {linksOn ? <Button label={t('pay.link.action', locale)} variant="secondary" onPress={() => router.push('/pay/request-link')} testID="request-link-open" /> : null}
      <TextField label={t('pay.amount.note', locale)} helper={t('pay.amount.noteHelper', locale)} value={s.note} onChangeText={model.setNote} maxLength={140} testID="request-note" />
    </Screen>
  );
}
