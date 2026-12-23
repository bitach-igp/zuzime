// M24 activation: the last four digits printed on the delivered card, under a fresh passkey
// step-up; the PIN is then set inside the processor's SDK and never passes through the app.
import { useEffect } from 'react';
import { Banner, Button, Screen, TextField, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams } from '../../src/navigation.ts';
import { useFlowEnd } from '../../src/flow-end.ts';
import { shippingView, type CardModel } from './card.model.ts';
import { useChosenCard, useCardModel } from './index.tsx';

export default function ActivateCardScreen() {
  const model = useCardModel();
  useChosenCard(model, useParams()['card']);
  return <ActivateCardView model={model} />;
}

export function ActivateCardView({ model }: { model: CardModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void (s.mode === 'loading' && model.load()), [model, s.mode]);
  const card = model.selected();
  const shipping = card ? shippingView(card) : undefined;
  // Activated, now or before this screen was opened again: the field and its button go (T-1958).
  const done = s.notice === 'card.activate.done' || shipping?.activated === true;
  const leave = useFlowEnd(done ? { href: '/card' } : {});
  const footer = done ? (
    <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" />
  ) : (
    <Button label={t('card.activate.action', locale)} onPress={() => void model.activate()} loading={s.busy} disabled={s.last4.length !== 4} testID="activate-submit" />
  );
  return (
    <Screen writing={s.busy} title={t('card.activate.title', locale)} {...(done ? {} : { subtitle: t('card.activate.body', locale) })} testID="screen-card-activate" footer={footer}>
      {s.needsStepUp ? <Banner tone="info" body={t('card.stepUp', locale)} testID="activate-stepup" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="activate-error" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="activate-done" /> : null}
      {shipping?.trackingUrl && !shipping.activated ? <Txt tone="secondary">{t('card.physical.tracking', locale)}: {`\u2066${shipping.trackingUrl}\u2069`}</Txt> : null}
      {done ? null : <TextField label={t('card.activate.last4', locale)} value={s.last4} onChangeText={model.setLast4} keyboardType="number-pad" maxLength={4} testID="activate-last4" />}
    </Screen>
  );
}
