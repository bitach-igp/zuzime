// M08 home: balances per purse (with the on-hold row when money is reserved), the identity card while
// verification is unfinished, the frozen-card banner, and recent activity. Merchant text is data.
// T-0911: the incident banner while a money capability is degraded (text only) and the quick actions
// for capabilities that are ok. T-1946: the greeting is the title, the member's initial beside it opens Settings, and
// Add, Send, Request and Convert stand in one row under the balance.
import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../src/api.ts';
import { useNow } from '../../src/clock.ts';
import { Platform, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { Avatar, Banner, BalanceHero, Button, Card, Icon, ListRow, Screen, SectionTitle, Skeleton, Txt, type IconName } from '../../src/components/index.ts';
import { useTheme } from '../../src/theme.ts';
import { t, useLocale, type CopyKey } from '../../src/i18n.ts';
import { useWholeWords, WHOLE_WORDS } from '../../src/whole-words.ts';
import { useStore } from '../../src/model.ts';
import { useSeenStore } from '../../src/seen-store.ts';
import { useSession } from '../../src/session.ts';
import { createIntentGate, createProfileGate } from '../intent.model.ts';
import { partyIdOf } from '../pay/pay.model.ts';
import { useRouter } from '../../src/navigation.ts';
import { activityRow, recentRows, whenText } from './activity.model.ts';
import { createHomeModel, fmt, frozenCard, greeting, heroActions, heroOf, incidentBanner, kycCard, listActions, moneyOn, purseRows, showBalanceHero, showRecentActivity, walletOn, type HomeModel, type QuickAction } from './home.model.ts';

/** The short word and the icon of each action in the row; its spoken name is the long one. */
const FACE: Partial<Record<QuickAction, { word: CopyKey; icon: IconName }>> = {
  add: { word: 'home.action.add', icon: 'plus' },
  send: { word: 'home.action.send', icon: 'arrow-up-right' },
  requests: { word: 'home.action.requests', icon: 'arrow-down-left' },
  convert: { word: 'home.action.convert', icon: 'arrow-left-right' },
};

export function useHomeModel(): HomeModel {
  const api = useApi();
  const router = useRouter();
  const now = useNow();
  const locale = useLocale();
  const session = useSession();
  const account = partyIdOf(session.accessToken());
  const seen = useSeenStore();
  // Asked when a read answers, not on a render: a signed-out member's model is not made again (T-1954).
  const signedIn = session.accessToken() !== undefined;
  const current = () => (session.accessToken() !== undefined) === signedIn && partyIdOf(session.accessToken()) === account;
  return useMemo(() => createHomeModel({ current, wallet: api.wallet, kyc: api.kyc, cards: api.cards, status: api.status, proposals: api.proposals, displayName: api.displayName, recipientProfile: api.recipientProfile, qualification: api.qualification, perDiem: api.perDiem, capabilities: () => api.club.getCapabilities(), intent: createIntentGate({ store: seen, accountId: account }), profilePrompt: createProfileGate({ store: seen, accountId: account }), router, now, locale }), [api, router, now, locale, session, account, signedIn, seen]);
}

export default function HomeScreen() {
  return <HomeView model={useHomeModel()} />;
}

export function HomeView({ model }: { model: HomeModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  const th = useTheme();
  useEffect(() => void model.load(), [model]);
  // The title and the avatar take a name only from a finished load: while loading, or with none, "Hi" and the person icon.
  const name = s.mode === 'ready' ? s.firstName || s.displayName : undefined;
  // Member text, shown as written and as its own run, so a name in the other writing direction keeps its order (as T-1751).
  const hi = greeting(name ? `\u2068${name}\u2069` : undefined);
  const header = {
    title: t(hi.key, locale, hi.vars),
    titleTestID: 'home-greeting',
    headerEnd: <SettingsButton {...(name ? { name } : {})} onPress={model.goSettings} />,
  };
  if (s.mode === 'loading') {
    return (
      <Screen {...header} testID="screen-home">
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'error') {
    return (
      <Screen {...header} testID="screen-home-error" footer={<Button label={t('common.retry', locale)} onPress={() => void model.load()} testID="home-retry" />}>
        <Banner tone="danger" body={t(s.error ?? 'common.error.generic', locale)} />
      </Screen>
    );
  }
  // T-1696: no money surface while the wallet and the card are not ok (the identity banner promises a card and payments).
  // T-1695: and none while the identity surface is off.
  const identity = moneyOn(s.service) ? kycCard(s.kyc, s.kycOff) : undefined;
  const frozen = frozenCard(s.cards);
  // T-1947: the newest five of both purses, each opening its own.
  const recent = recentRows(s.accounts, s.transactions, 5);
  const firstPurse = purseRows(s.accounts)[0]?.accountId;
  const incident = incidentBanner(s.service);
  const actions = listActions(s.service);
  const row = heroActions(s.service);
  const hero = heroOf(s.accounts);
  const purses = purseRows(s.accounts);
  const balance = showBalanceHero(s.service, s.accounts);
  const activity = showRecentActivity(s.service, recent.length);
  // Every money service off and nothing to show: the two rows about the member keep the page from being a title alone.
  const bare = !balance && !row.length && !actions.length && !activity && !s.perDiems.length && !s.fundedPerDiems.length && !s.funderAvailable;
  return (
    <Screen {...header} testID="screen-home">
      {/* Staff-written incident copy, shown as text: no action, no link. */}
      {incident ? <Banner tone="warning" title={incident.title} body={incident.body} testID="home-incident" /> : null}
      {identity ? <Banner tone={identity.tone} title={t('home.kyc.title', locale)} body={t(identity.body, locale)} {...(identity.action ? { action: { label: t('home.kyc.action', locale), onPress: model.goVerify } } : {})} testID="home-kyc" /> : null}
      {frozen ? <Banner tone="danger" body={t('home.card.frozen', locale)} action={{ label: t('home.card.action', locale), onPress: model.goCard }} testID="home-frozen" /> : null}
      {s.proposalsWaiting > 0 ? <Banner tone="info" body={t(s.proposalsWaiting === 1 ? 'home.proposals' : 'home.proposalsMany', locale, { count: s.proposalsWaiting })} action={{ label: t('home.proposals.open', locale), onPress: model.goProposals }} testID="home-proposals" /> : null}
      {balance ? (
        <BalanceHero
          label={t('home.hero.label', locale)}
          ils={hero.ils}
          {...(hero.usd ? { usd: hero.usd } : {})}
          {...(purses.length
            ? {
                purses: purses.map((p) => ({
                  currency: p.currency,
                  available: p.available,
                  ...(p.hasHolds ? { holds: p.holds, holdsText: t('home.purse.holds', locale, { amount: fmt(p.holds, locale) }) } : {}),
                  availableLabel: t(`home.purse.available.${p.currency}`, locale),
                  seeAllLabel: t('home.seeAll', locale),
                  onOpen: () => model.goWallet(p.accountId),
                })),
              }
            : {})}
          testID="home-hero"
        />
      ) : null}
      {hero.empty && walletOn(s.service) ? (
        <Card testID="home-empty">
          <Txt variant="headline">{t('home.empty.title', locale)}</Txt>
          <Txt tone="secondary">{t('home.empty.body', locale)}</Txt>
        </Card>
      ) : null}
      {row.length ? (
        <Actions items={row.map((q) => ({ key: q.action, label: t(q.label, locale), word: t(FACE[q.action]!.word, locale), icon: FACE[q.action]!.icon, href: q.href }))} onGo={(href) => router.push(href)} />
      ) : null}
      {s.perDiems.length ? (
        <Card testID="home-per-diem">
          {s.perDiems.map((p, i) => (
            <ListRow key={p.enrolmentId} title={t('perDiem.entry', locale, { institution: p.institutionName })} subtitle={t('perDiem.entry.hint', locale)} onPress={() => model.goPerDiem(p.enrolmentId)} {...(i === s.perDiems.length - 1 ? { last: true } : {})} testID={`home-per-diem-${i}`} />
          ))}
        </Card>
      ) : null}
      {s.fundedPerDiems.length ? (
        <Card testID="home-funded-per-diem">
          {s.fundedPerDiems.map((p, i) => (
            <ListRow
              key={p.enrolmentId}
              title={p.memberName ? t('perDiem.funded.entry', locale, { name: p.memberName, institution: p.institutionName }) : t('perDiem.funded.entryNoName', locale, { institution: p.institutionName })}
              subtitle={t('perDiem.funded.hint', locale)}
              onPress={() => model.goFundedPerDiem(p.enrolmentId)}
              {...(i === s.fundedPerDiems.length - 1 ? { last: true } : {})}
              testID={`home-funded-per-diem-${i}`}
            />
          ))}
        </Card>
      ) : null}
      {bare && (s.profileAvailable || s.qualificationAvailable) ? (
        <Card testID="home-about">
          {s.profileAvailable ? <ListRow title={t('profile.entry', locale)} subtitle={t('profile.entry.hint', locale)} onPress={model.goProfile} testID="home-profile" /> : null}
          {s.qualificationAvailable ? <ListRow title={t('qualification.entry', locale)} subtitle={t('qualification.entry.hint', locale)} onPress={model.goQualification} testID="home-qualification" /> : null}
        </Card>
      ) : null}
      {/* Funder mode (decision 1): any signed-in adult may pay for someone's membership (T-0308). */}
      {s.funderAvailable ? (
        <Card testID="home-funder">
          <ListRow title={t('family.entry', locale)} onPress={() => router.push('/funder/family')} testID="home-family" />
          <ListRow title={t('funder.entry', locale)} onPress={() => router.push('/funder/plans')} last testID="home-funder-entry" />
        </Card>
      ) : null}
      {actions.length ? (
        <Card testID="home-quick">
          <Txt variant="headline">{t('home.quick.title', locale)}</Txt>
          {actions.map((q, i) => (
            <ListRow key={q.action} title={t(q.label, locale)} onPress={() => router.push(q.href)} last={i === actions.length - 1} testID={`home-quick-${q.action}`} />
          ))}
        </Card>
      ) : null}
      {activity ? (
        <View testID="home-recent" style={{ gap: th.space[3] }}>
          <SectionTitle title={t('home.recent', locale)} {...(firstPurse ? { action: { label: t('home.seeAll', locale), onPress: () => model.goWallet(firstPurse), testID: 'home-see-all' } } : {})} />
          {s.activityUnavailable || recent.length ? (
            <Card>
              {s.activityUnavailable ? <Txt tone="secondary">{t('home.unavailable', locale)}</Txt> : null}
              {recent.map(({ accountId, tx }) => (
                <ListRow key={`${accountId}:${tx.id}`} {...activityRow(tx, locale, whenText(tx.at, model.now(), locale))} onPress={() => router.push(`/wallet/transaction?id=${encodeURIComponent(tx.id)}&account=${encodeURIComponent(accountId)}`)} testID={`home-tx-${tx.id}`} />
              ))}
            </Card>
          ) : null}
        </View>
      ) : null}
    </Screen>
  );
}

/** The member's initial, at the header's end: the way to Settings. */
function SettingsButton({ name, onPress }: { name?: string; onPress: () => void }) {
  const th = useTheme();
  const locale = useLocale();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('home.openSettings', locale)}
      onPress={onPress}
      testID="home-open-settings"
      style={({ pressed }) => [styles.middle, { minWidth: th.size.touch, minHeight: th.size.touch, opacity: pressed ? 0.7 : 1 }]}
    >
      <Avatar {...(name ? { name } : {})} />
    </Pressable>
  );
}

interface Action {
  key: string;
  label: string;
  word: string;
  icon: IconName;
  href: string;
}

/**
 * The actions under the balance: four equal columns, filled from the reading start, so fewer keep their size. With large text,
 * or once a browser draws a word wider than its column, two lines of two. The first shown is filled.
 */
function Actions({ items, onGo }: { items: readonly Action[]; onGo(href: string): void }) {
  const th = useTheme();
  const locale = useLocale();
  const { width, fontScale } = useWindowDimensions();
  const [cramped, setCramped] = useState(false);
  useEffect(() => setCramped(false), [width, fontScale, locale]);
  const two = fontScale > 1.3 || cramped;
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  return (
    <View style={[styles.row, { marginHorizontal: -th.space[1], rowGap: th.space[3] }, webDirection]} testID="home-quick-row">
      {items.map((q, i) => (
        <ActionTile key={q.key} action={q} filled={i === 0} width={two ? '50%' : '25%'} onPress={() => onGo(q.href)} onCramped={() => setCramped(true)} />
      ))}
    </View>
  );
}

function ActionTile({ action, filled, width, onPress, onCramped }: { action: Action; filled: boolean; width: '25%' | '50%'; onPress: () => void; onCramped: () => void }) {
  const th = useTheme();
  const word = useWholeWords(onCramped);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={action.label}
      onPress={onPress}
      testID={`home-quick-${action.key}`}
      style={({ pressed }) => [styles.middle, { width, minHeight: th.size.touch, paddingHorizontal: th.space[1], gap: th.space[2], opacity: pressed ? 0.7 : 1 }]}
    >
      <View
        testID={`home-quick-${action.key}-tile`}
        style={[
          styles.middle,
          { width: th.size.action, height: th.size.action, borderRadius: th.radius.button },
          filled ? { backgroundColor: th.color.action.primary } : { backgroundColor: th.color.bg.surface, boxShadow: th.glow.action },
        ]}
      >
        <Icon name={action.icon} size={th.icon.size.lg} color={filled ? th.color.text.onAction : th.color.action.primary} />
      </View>
      <Txt ref={word} variant="caption" style={[styles.word, { fontWeight: '600' }, WHOLE_WORDS]}>
        {action.word}
      </Txt>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', alignSelf: 'stretch' },
  middle: { alignItems: 'center', justifyContent: 'center' },
  word: { alignSelf: 'stretch', textAlign: 'center' },
});
