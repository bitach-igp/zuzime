// M23 lost or stolen: close the card now, remove it from every wallet, and go straight to the
// replacement order for a physical card. Closing needs a fresh passkey step-up.
import { useEffect } from 'react';
import { Banner, Button, Card, Screen, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams } from '../../src/navigation.ts';
import { useFlowEnd } from '../../src/flow-end.ts';
import { newCardOffered, type CardModel, type LostReason } from './card.model.ts';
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
  useEffect(() => () => model.close(), [model]);
  useEffect(() => void (s.mode === 'loading' && model.load()), [model, s.mode]);
  const card = model.selected();
  // The card shown is the one that took the place of the closed one (T-1778): it is not the one to report here.
  const replaced = s.notice === 'card.new.done' || s.notice === 'card.new.exists';
  // Reported, now or before this screen was opened again: there is nothing left to report here (T-1958).
  const done = s.notice === 'card.lost.done' || card?.status === 'closed' || replaced;
  // Back waits for the answer to what was asked (T-1958), so that it is read here.
  const leave = useFlowEnd(s.busy ? { href: '/card', blocked: true } : done ? { href: '/card' } : {});
  // One primary button: while a new card is offered here, "Done" is the second.
  const offering = card?.type === 'virtual' && card.status === 'closed' && newCardOffered(s);
  return (
    <Screen title={t(replaced ? 'card.title' : 'card.lost.title', locale)} {...(card ? { subtitle: `${t(`card.type.${card.type}`, locale)} · ${t('card.ending', locale, { last4: card.last4 })}` } : {})} testID="screen-card-lost" {...(done ? { footer: <Button label={t('common.done', locale)} variant={offering ? 'secondary' : 'primary'} onPress={leave} testID="flow-done" /> } : {})}>
      {s.needsStepUp ? <Banner tone="info" body={t('card.stepUp', locale)} testID="lost-stepup" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="lost-done" /> : null}
      {card?.type === 'virtual' && card.status === 'closed' ? <NewCardOffer model={model} /> : null}
      {card && !done ? (
        <>
          <Txt>{t(s.physicalOn ? 'card.lost.body' : 'card.lost.body.noReplacement', locale)}</Txt>
          <Card>
            {REASONS.map((r) => (
              <Button key={r} label={t(`card.lost.reason.${r}`, locale)} variant="quietDanger" onPress={() => void model.reportLost(r)} testID={`lost-${r}`} />
            ))}
          </Card>
        </>
      ) : null}
      {!done && (card?.status === 'active' || card?.status === 'inactive') ? <Button label={t('card.freeze', locale)} variant="secondary" onPress={() => void model.freeze()} loading={s.busy} testID="lost-freeze" /> : null}
    </Screen>
  );
}
