// M23 lost or stolen: close the card now, remove it from every wallet, and go straight to the
// replacement order for a physical card. Closing needs a fresh passkey step-up.
import { useEffect } from 'react';
import { Banner, Button, Card, EmptyState, Screen, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { finish, useParams, useRouter } from '../../src/navigation.ts';
import { useFlowEnd } from '../../src/flow-end.ts';
import { lostBody, newCardOffered, type CardModel, type LostReason } from './card.model.ts';
import { NewCardOffer, useChosenCard, useCardModel } from './index.tsx';

export default function LostCardScreen() {
  const model = useCardModel();
  useChosenCard(model, useParams()['card']);
  return <LostCardView model={model} />;
}

const REASONS: LostReason[] = ['lost', 'stolen', 'damaged'];

export function LostCardView({ model }: { model: CardModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  useEffect(() => () => model.close(), [model]);
  // Once per screen: "Try again" reads for itself.
  useEffect(() => void (model.store.get().mode === 'loading' && model.load()), [model]);
  const card = model.selected();
  // The card shown is the one that took the place of the closed one (T-1778): it is not the one to report here.
  const replaced = s.notice === 'card.new.done' || s.notice === 'card.new.exists';
  // Reported, now or before this screen was opened again: there is nothing left to report here (T-1958).
  const done = s.notice === 'card.lost.done' || card?.status === 'closed' || replaced;
  // Back waits for the answer to what was asked (T-1958), so that it is read here.
  const leave = useFlowEnd(s.busy ? { href: '/card', blocked: true } : done ? { href: '/card' } : {});
  // One primary button: while a new card is offered here, "Done" is the second.
  const offering = card?.type === 'virtual' && card.status === 'closed' && newCardOffered(s);
  // The cards were read and there is none: there is nothing to report.
  const none = s.mode === 'none' && !card;
  const footer = done ? (
    <Button label={t('common.done', locale)} variant={offering ? 'secondary' : 'primary'} onPress={leave} testID="flow-done" />
  ) : none ? (
    <Button label={t('common.back', locale)} variant="secondary" onPress={() => finish(router, '/card')} testID="lost-back" />
  ) : undefined;
  return (
    <Screen title={t(replaced ? 'card.title' : 'card.lost.title', locale)} {...(card ? { subtitle: `${t(`card.type.${card.type}`, locale)} · ${t('card.ending', locale, { last4: card.last4 })}` } : {})} testID="screen-card-lost" {...(footer ? { footer } : {})}>
      {s.needsStepUp ? <Banner tone="info" body={t('card.stepUp', locale)} testID="lost-stepup" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} {...(s.mode === 'error' && !card ? { action: { label: t('common.retry', locale), onPress: () => void model.load() } } : {})} /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="lost-done" /> : null}
      {card?.type === 'virtual' && card.status === 'closed' ? <NewCardOffer model={model} /> : null}
      {none ? <EmptyState title={t('card.none.title', locale)} body={t('card.none.body', locale)} /> : null}
      {card && !done ? (
        <>
          <Txt>{t(lostBody(s, card), locale)}</Txt>
          <Card>
            {REASONS.map((r) => (
              <Button key={r} label={t(`card.lost.reason.${r}`, locale)} variant="quietDanger" onPress={() => void model.reportLost(r)} testID={`lost-${r}`} />
            ))}
          </Card>
        </>
      ) : null}
      {/* Only an active card can be frozen. */}
      {!done && card?.status === 'active' ? <Button label={t('card.freeze', locale)} variant="secondary" onPress={() => void model.freeze()} loading={s.busy} testID="lost-freeze" /> : null}
    </Screen>
  );
}
