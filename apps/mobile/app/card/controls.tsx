// M21 card controls: toggles for ATM and online, the limits, blocked categories and allowed
// countries, each marked when the funder set it and disabled for the member with the reason.
import { useEffect } from 'react';
import { Banner, Button, Card, EmptyState, ListRow, Screen, Skeleton, Toggle, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { finish, useParams, useRouter } from '../../src/navigation.ts';
import { controlRows, type CardModel } from './card.model.ts';
import { useChosenCard, useCardModel } from './index.tsx';

export default function CardControlsScreen() {
  const model = useCardModel();
  useChosenCard(model, useParams()['card']);
  return <CardControlsView model={model} />;
}

export function CardControlsView({ model }: { model: CardModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  // Once per screen: "Try again" reads for itself.
  useEffect(() => void (model.store.get().mode === 'loading' && model.load()), [model]);
  const card = model.selected();
  if (s.mode === 'loading' && !card) {
    return (
      <Screen title={t('card.controls.title', locale)} testID="screen-card-controls">
        <Skeleton />
      </Screen>
    );
  }
  // A read that failed, or one that found no card (T-1964): say which, with a way to the card screen. A closed card has no
  // controls, also when another card is open (T-1972).
  if (s.mode === 'none' || !card || card.status === 'closed') {
    return (
      <Screen title={t('card.controls.title', locale)} testID="screen-card-controls" footer={<Button label={t('common.back', locale)} variant="secondary" onPress={() => finish(router, '/card')} testID="controls-back" />}>
        {s.mode === 'error' ? (
          <Banner tone="danger" body={t(s.error ?? 'common.error.generic', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="controls-error" />
        ) : (
          // Cards that are all closed are not a missing identity check (T-1950).
          <EmptyState title={t(s.cards.length ? 'card.controls.closed.title' : 'card.none.title', locale)} body={t(s.cards.length ? 'card.controls.closed.body' : 'card.none.body', locale)} />
        )}
      </Screen>
    );
  }
  // Assistant purchases are listed only while they are on.
  const rows = controlRows(card, locale).filter((r) => r.key !== 'agentPurchases' || s.agenticOn);
  return (
    <Screen writing={s.busy} title={t('card.controls.title', locale)} subtitle={`${t(`card.type.${card.type}`, locale)} · ${t('card.ending', locale, { last4: card.last4 })}`} testID="screen-card-controls">
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="controls-error" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} /> : null}
      <Card>
        {rows
          .filter((r) => r.key === 'atm' || r.key === 'online')
          .map((r) => (
            <Toggle key={r.key} label={t(r.label, locale)} {...(r.locked ? { hint: t('card.locked.hint', locale) } : {})} value={r.value === true} onChange={(v) => void (s.busy ? undefined : model.setToggle(r.key as 'atm' | 'online', v))} disabled={r.locked} testID={`control-${r.key}`} />
          ))}
      </Card>
      <Card>
        {rows
          .filter((r) => r.key !== 'atm' && r.key !== 'online')
          .map((r, i, all) => (
            <ListRow key={r.key} title={t(r.label, locale)} {...(r.locked ? { subtitle: t('card.locked.hint', locale) } : {})} trailing={r.text ? t(r.text.key, locale, r.text.params) : typeof r.value === 'string' && r.value ? r.value : t('card.controls.noLimit', locale)} last={i === all.length - 1} testID={`control-${r.key}`} />
          ))}
      </Card>
      {card.lockedByFunder.length ? <Txt tone="secondary">{t('card.locked.refused', locale)}</Txt> : null}
    </Screen>
  );
}
