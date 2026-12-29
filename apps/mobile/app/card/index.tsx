// M20 card home: status, last four digits, wallets, freeze or unfreeze, lost or stolen, controls
// and physical ordering or activation. Nothing on this screen is card data.
import { useContext, useEffect, useMemo } from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { uuidv7 } from '@zuz/domain';
import { useApi } from '../../src/api.ts';
import { onAppActive } from '../../src/app-active.ts';
import { Badge, Banner, Button, Card, EmptyState, ListRow, Screen, SectionTitle, Skeleton, Txt } from '../../src/components/index.ts';
import { CONSENT_HREF, ConsentGateContext } from '../../src/consent.ts';
import { useDevice } from '../../src/device.ts';
import { isRtl, t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { href, useRouter } from '../../src/navigation.ts';
import { createRefusals } from '../../src/refusals.ts';
import { useSession } from '../../src/session.ts';
import { useTheme, useThemeMode } from '../../src/theme.ts';
import { partyIdOf } from '../pay/pay.model.ts';
import { cardArt, cardDigits, cardName, createCardModel, holdsPhysical, lateReport, newCardOffered, orderRowShown, shippingView, statusBanner, walletOffered, type CardModel } from './card.model.ts';

export function useCardModel(): CardModel {
  const api = useApi();
  const router = useRouter();
  const device = useDevice();
  const session = useSession();
  const gate = useContext(ConsentGateContext);
  const locale = useLocale();
  return useMemo(() => createCardModel({ refusals: createRefusals({ gate, router, locale }), cards: api.cards, me: partyIdOf(session.accessToken()) ?? '', capabilities: () => api.club.getCapabilities(), router, newKey: uuidv7, deviceId: () => `${device.info.platform}:${device.info.osVersion}`, platform: device.info.platform }), [api, router, device, session, gate, locale]);
}

/** Selects the card named by the `card` route param once the cards have loaded; any other value leaves the default. */
export function useChosenCard(model: CardModel, cardId: string | undefined): void {
  const loaded = useStore(model.store).mode !== 'loading';
  useEffect(() => {
    if (loaded && model.store.get().cards.some((c) => c.id === cardId)) model.select(cardId!);
  }, [model, loaded, cardId]);
}

export default function CardHomeScreen() {
  return <CardHomeView model={useCardModel()} />;
}

/** T-1778: "Get a new card" while one is offered, and the way to the documents that are owed first. */
export function NewCardOffer({ model, variant = 'primary' }: { model: CardModel; variant?: 'primary' | 'secondary' }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  if (!newCardOffered(s)) return null;
  return (
    <>
      {s.error === 'payout.error.consent' ? <Button label={t('payout.consent.review', locale)} variant="secondary" onPress={() => router.push(href(CONSENT_HREF, { returnTo: '/card' }))} testID="card-consent" /> : null}
      <Button label={t('card.new.action', locale)} variant={variant} onPress={() => void model.getNewCard()} loading={s.busy} testID="card-new" />
    </>
  );
}

export function CardHomeView({ model }: { model: CardModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  // A report answered after its screen closed (T-1958): the cards are read again, and it is said here once.
  const late = useStore(lateReport).answer;
  // The same for a new card (T-1778).
  useStore(model.asks);
  const landed = model.newCardLanded();
  // Opening the screen, also on the way back from another one, reads the cards; so does an answer that arrived meanwhile.
  useEffect(() => void model.load(), [model, late]);
  useEffect(() => void (landed && model.load()), [model, landed]);
  useEffect(() => onAppActive(() => void model.refresh()), [model]);
  useEffect(
    () => () => {
      if (lateReport.get().answer) lateReport.set({});
      model.newCardSeen();
      model.close();
    },
    [model],
  );
  const closed = late !== undefined && (!late.failed || s.cards.some((c) => c.id === late.cardId && c.status === 'closed'));
  // With no card open the order is this screen's own button (T-2244), which the late report's line does not repeat.
  const replacement = s.mode === 'none' && orderRowShown(s);
  const replacing = closed && late.physical && s.physicalOn && !holdsPhysical(s.cards) && !replacement;
  const lateBanner = late ? (
    <Banner
      tone={closed ? 'success' : 'danger'}
      body={t(closed ? 'card.lost.done' : 'card.lost.unconfirmed', locale)}
      {...(replacing ? { action: { label: t('card.lost.replace', locale), onPress: () => router.push('/card/physical') } } : {})}
      testID="card-late-report"
    />
  ) : null;
  const said = (
    <>
      {s.needsStepUp ? <Banner tone="info" body={t('card.stepUp', locale)} testID="card-stepup" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale, s.errorVars)} /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} /> : null}
      {landed && !s.notice && s.cards.some((c) => c.type === 'virtual' && c.status !== 'closed') ? <Banner tone="success" body={t('card.new.done', locale)} testID="card-new-landed" /> : null}
      {lateBanner}
    </>
  );
  const offered = newCardOffered(s);
  const replaceButton = replacement ? <Button label={t('card.lost.replace', locale)} {...(offered ? { variant: 'secondary' as const } : {})} onPress={() => router.push('/card/physical')} testID="card-replace" /> : null;
  const card = model.selected();
  const banner = card ? statusBanner(card) : undefined;
  const shipping = card ? shippingView(card) : undefined;

  if (s.mode === 'loading') {
    return (
      <Screen title={t('card.title', locale)} testID="screen-card">
        <Skeleton />
      </Screen>
    );
  }
  // Cards that could not be read are not a member with no card: nothing is said about one, and the read can be made again.
  if (s.mode === 'error' && !card) {
    return (
      <Screen title={t('card.title', locale)} testID="screen-card">
        <Banner tone="danger" body={t(s.error ?? 'common.error.generic', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="card-error" />
        {lateBanner}
      </Screen>
    );
  }
  // Cards that are all closed, with no new one on offer, are not a member who never had one (T-1972).
  if (s.mode === 'none' && !offered && s.cards.length > 0) {
    return (
      <Screen title={t('card.title', locale)} testID="screen-card-none" {...(replaceButton ? { footer: replaceButton } : {})}>
        {said}
        <EmptyState title={t('card.onlyClosed.title', locale)} body={t(replacement ? 'card.onlyClosed.replace.body' : 'card.onlyClosed.body', locale)} />
      </Screen>
    );
  }
  if (s.mode === 'none' || !card) {
    return (
      <Screen title={t('card.title', locale)} testID="screen-card-none" footer={offered ? <><NewCardOffer model={model} />{replaceButton}</> : <Button label={t('card.none.action', locale)} onPress={model.goVerify} testID="card-verify" />}>
        {said}
        <EmptyState title={t(offered ? 'card.new.title' : 'card.none.title', locale)} body={t(offered ? 'card.new.body' : 'card.none.body', locale)} />
      </Screen>
    );
  }

  // A closed card has no controls to change and nothing to report.
  const open = card.status !== 'closed';
  const order = orderRowShown(s);
  const wallet = walletOffered(s, card);

  return (
    <Screen
      title={t('card.title', locale)}
      subtitle={`${t(`card.type.${card.type}`, locale)} · ${cardName(card, locale)}`}
      testID="screen-card"
      footer={
        card.status === 'frozen' ? (
          <Button label={t('card.unfreeze', locale)} onPress={() => void model.unfreeze()} loading={s.busy} testID="card-unfreeze" />
        ) : card.status === 'active' ? (
          <Button label={t('card.freeze', locale)} variant="secondary" onPress={() => void model.freeze()} loading={s.busy} testID="card-freeze" />
        ) : undefined
      }
    >
      {said}
      {banner ? <Banner tone={banner.tone} body={t(banner.key, locale)} testID={`card-banner-${card.status}`} /> : null}
      <CardArtView card={card} />
      {/* One primary button: with "Unfreeze" in the footer the offer is the second. */}
      <NewCardOffer model={model} {...(card.status === 'frozen' ? { variant: 'secondary' as const } : {})} />
      <Card>
        <ListRow title={t(`card.status.${card.status}`, locale)} trailing={cardDigits(card) ?? t('card.yourNew', locale)} icon={{ name: 'credit-card', tint: 'blue' }} last={!open && !order} />
        {shipping?.shipped && !shipping.activated ? <ListRow title={t('card.physical.ordered', locale)} {...(shipping.trackingUrl ? { subtitle: shipping.trackingUrl } : {})} icon={{ name: 'calendar-days', tint: 'orange' }} /> : null}
        {shipping && !shipping.activated ? <ListRow title={t('card.activate.title', locale)} icon={{ name: 'check', tint: 'green' }} onPress={() => router.push(href('/card/activate', { card: card.id }))} /> : null}
        {order ? <ListRow title={t('card.physical.title', locale)} icon={{ name: 'credit-card', tint: 'orange' }} onPress={() => router.push('/card/physical')} last={!open} /> : null}
        {open ? (
          <>
            <ListRow title={t('card.controls', locale)} icon={{ name: 'shield-check', tint: 'blue' }} onPress={() => router.push(href('/card/controls', { card: card.id }))} />
            <ListRow title={t('card.lost', locale)} icon={{ name: 'lock', tint: 'pink' }} onPress={() => router.push(href('/card/lost', { card: card.id }))} last />
          </>
        ) : null}
      </Card>
      {/* A wallet that holds the card is listed also while adding one is off. */}
      {wallet || card.tokens.length > 0 ? (
        <>
          <SectionTitle title={t('card.tokens.title', locale)} />
          <Card>
            {card.tokens.length === 0 ? <ListRow title={t('card.tokens.none', locale)} last /> : null}
            {card.tokens.map((tok, i) => (
              <ListRow key={`${tok.wallet}-${tok.deviceId}`} title={t(`card.tokens.${tok.wallet}`, locale)} icon={{ name: 'smartphone', tint: 'blue' }} trailing={t(`card.tokens.${tok.status}`, locale)} last={i === card.tokens.length - 1} />
            ))}
          </Card>
        </>
      ) : null}
      {wallet ? <Button label={t(`card.addToWallet.${wallet}`, locale)} variant="secondary" onPress={() => void model.addToWallet(wallet)} disabled={s.busy} testID={`card-wallet-${wallet}`} /> : null}
      {s.cards.length > 1 ? (
        <Card>
          {s.cards.map((c, i) => (
            <ListRow key={c.id} title={t(`card.type.${c.type}`, locale)} subtitle={t(c.type === 'physical' && c.status === 'inactive' ? 'card.physical.ordered' : `card.status.${c.status}`, locale)} selected={c.id === card.id} onPress={() => model.select(c.id)} last={i === s.cards.length - 1} />
          ))}
        </Card>
      ) : null}
      {card.status === 'closed' ? <Badge label={t('card.status.closed', locale)} tone="warning" /> : null}
    </Screen>
  );
}

/**
 * The card illustration (T-1950): the balance card's gradient without its facets, the type and last four (or the name of a new card) in white, which is
 * over 4.5:1 on every stop; the gradient is mirrored in Hebrew. While frozen, not activated or closed the face is the plain
 * muted text colour (never `opacity`, which would dim the text too) and a status chip sits on it: white on it is 6.1:1
 * light, and the dark theme's onAction 8.1:1.
 */
function CardArtView({ card }: { card: Parameters<typeof cardArt>[0] }) {
  const th = useTheme();
  const mode = useThemeMode();
  const locale = useLocale();
  const art = cardArt(card);
  const { hero } = th.color;
  const face = art.dimmed
    ? { backgroundColor: th.color.text.secondary }
    : { backgroundColor: hero.mid, backgroundImage: `linear-gradient(${isRtl(locale) ? 225 : 135}deg, ${hero.start} 0%, ${hero.mid} ${mode === 'dark' ? 50 : 55}%, ${hero.end} 100%)` };
  const tone = art.dimmed ? 'onAction' : 'heroText';
  // On native the face mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: isRtl(locale) ? ('rtl' as const) : ('ltr' as const) } : null;
  return (
    <View
      testID="card-art"
      accessible
      accessibilityLabel={`${art.brand} ${t(art.typeKey, locale)}. ${cardName(card, locale)}${art.overlayKey ? `. ${t(art.overlayKey, locale)}` : ''}`}
      style={[styles.art, face, { borderRadius: th.radius.card, padding: th.space[5], gap: th.space[6] }, webDirection]}
    >
      <Txt variant="caption" tone={tone}>
        {`${art.brand} · ${t(art.typeKey, locale)}`}
      </Txt>
      <Txt variant="title2" tone={tone} {...(art.masked ? { tabular: true, style: styles.number } : {})} testID="card-art-number">
        {art.masked ?? t('card.yourNew', locale)}
      </Txt>
      {art.overlayKey ? (
        <View style={[styles.overlay, { backgroundColor: th.color.bg.surface, borderRadius: th.radius.sm, paddingHorizontal: th.space[2] }]} testID="card-art-overlay">
          <Txt variant="micro" tone="primary">
            {t(art.overlayKey, locale)}
          </Txt>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({ art: { alignSelf: 'stretch' }, number: { writingDirection: 'ltr', alignSelf: 'flex-start' }, overlay: { alignSelf: 'flex-start' } });
