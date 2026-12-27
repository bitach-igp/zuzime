// M24 activation: the last four digits printed on the delivered card, under a fresh passkey
// step-up. No PIN passes through the app.
import { useEffect } from 'react';
import { Banner, Button, EmptyState, Screen, Skeleton, TextField, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { finish, useParams, useRouter } from '../../src/navigation.ts';
import { useFlowEnd } from '../../src/flow-end.ts';
import { activationCard, shippingView, type CardModel } from './card.model.ts';
import { useChosenCard, useCardModel } from './index.tsx';

export default function ActivateCardScreen() {
  const model = useCardModel();
  useChosenCard(model, useParams()['card']);
  return <ActivateCardView model={model} />;
}

export function ActivateCardView({ model }: { model: CardModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  // Once per screen: "Try again" reads for itself.
  useEffect(() => void (model.store.get().mode === 'loading' && model.load()), [model]);
  // Only a card that is picked counts: with every card closed and none named there is none.
  const card = activationCard(s.cards, s.cards.find((c) => c.id === s.selectedId));
  const shipping = card ? shippingView(card) : undefined;
  const closed = card?.status === 'closed';
  // Activated, now or before this screen was opened again, or closed since: the field and its button go (T-1958).
  const done = closed || s.notice === 'card.activate.done' || shipping?.activated === true;
  const leave = useFlowEnd(done ? { href: '/card' } : {});
  const footer = done ? (
    <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" />
  ) : (
    <Button label={t('card.activate.action', locale)} onPress={() => void model.activate()} loading={s.busy} disabled={s.last4.length !== 4} testID="activate-submit" />
  );
  const nothing = <EmptyState title={t('card.activate.none.title', locale)} body={t('card.activate.none.body', locale)} />;
  // No card to activate: still being read, not read, none held or none waiting. There is no field to fill then.
  if (!card && !done) {
    return (
      <Screen title={t('card.activate.title', locale)} testID="screen-card-activate" {...(s.mode === 'loading' ? {} : { footer: <Button label={t('common.back', locale)} variant="secondary" onPress={() => finish(router, '/card')} testID="activate-back" /> })}>
        {s.mode === 'loading' ? (
          <Skeleton />
        ) : s.mode === 'error' ? (
          <Banner tone="danger" body={t(s.error ?? 'common.error.generic', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="activate-error" />
        ) : s.cards.length ? (
          nothing
        ) : (
          <EmptyState title={t('card.none.title', locale)} body={t('card.none.body', locale)} />
        )}
      </Screen>
    );
  }
  return (
    <Screen writing={s.busy} title={t('card.activate.title', locale)} {...(done ? {} : { subtitle: t('card.activate.body', locale) })} testID="screen-card-activate" footer={footer}>
      {s.needsStepUp ? <Banner tone="info" body={t('card.stepUp', locale)} testID="activate-stepup" /> : null}
      {closed ? <Banner tone="warning" body={t('card.banner.closed', locale)} testID="activate-closed" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale, s.errorVars)} testID="activate-error" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="activate-done" /> : null}
      {shipping?.activated && !closed && !s.notice ? nothing : null}
      {shipping?.trackingUrl && !shipping.activated ? <Txt tone="secondary">{t('card.physical.tracking', locale)}: {`\u2066${shipping.trackingUrl}\u2069`}</Txt> : null}
      {done ? null : <TextField label={t('card.activate.last4', locale)} value={s.last4} onChangeText={model.setLast4} keyboardType="number-pad" maxLength={4} testID="activate-last4" />}
    </Screen>
  );
}
