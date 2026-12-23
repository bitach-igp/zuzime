// P01–P03 in funder mode (T-0308): the plans on offer in a market side by side, a card saved on the billing vendor's
// sheet, then on to P04. Before the funder's T1 is approved, Continue goes to identity verification first.
import { useEffect, useMemo } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, EmptyState, Icon, Screen, SegmentedControl, Skeleton, Txt } from '../../src/components/index.ts';
import { isRtl, t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { createPlansModel, fmt, type CardSheet, type Market, type PlansModel } from './plans.model.ts';

const MARKETS: readonly Market[] = ['US', 'IL'];

/**
 * The card sheet this build binds: the billing simulator's sheets complete at once, as the simulator saves no card
 * data; any other is the live vendor's, which the live adapter's card (T-0301) binds, so until then nothing is saved.
 */
export const simulatorCardSheet: CardSheet = { present: async (clientSecret) => (clientSecret.endsWith('_secret_sim') ? 'completed' : 'cancelled') };

export function usePlansModel(): PlansModel {
  const api = useApi();
  const router = useRouter();
  return useMemo(() => createPlansModel({ funder: api.funder, kyc: api.kyc, sheet: simulatorCardSheet, router, capabilities: () => api.club.getCapabilities() }), [api, router]);
}

export default function FunderPlansScreen() {
  return <FunderPlansView model={usePlansModel()} />;
}

/** Which plan is taken (T-1955): a button that is spoken as selected, with a check on the chosen one. */
function Choose({ label, on, onPress, testID }: { label: string; on: boolean; onPress: () => void; testID: string }) {
  const th = useTheme();
  const locale = useLocale();
  const webDirection = Platform.OS === 'web' ? { direction: isRtl(locale) ? ('rtl' as const) : ('ltr' as const) } : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: on }}
      aria-pressed={on}
      onPress={onPress}
      testID={testID}
      style={({ pressed }) => [
        styles.choose,
        { minHeight: th.size.touch, gap: th.space[2], padding: th.space[3], borderRadius: th.radius.button, borderWidth: th.borderWidth.input, borderColor: on ? th.color.action.primary : th.color.border.strong, backgroundColor: on ? th.color.action.primarySubtle : 'transparent', opacity: pressed ? 0.7 : 1 },
        webDirection,
      ]}
    >
      {on ? <Icon name="check" size={th.icon.size.md} color={th.color.action.onSubtle} /> : null}
      <Txt variant="button" tone={on ? 'onSubtle' : 'action'} style={styles.chooseText}>
        {label}
      </Txt>
    </Pressable>
  );
}

export function FunderPlansView({ model }: { model: PlansModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  useEffect(() => void model.load(), [model]);

  if (s.mode === 'loading') {
    return (
      <Screen title={t('funder.plans.title', locale)} testID="screen-funder-plans">
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'off') {
    return (
      <Screen title={t('funder.plans.title', locale)} testID="screen-funder-plans-off">
        <EmptyState title={t('funder.off.title', locale)} body={t('funder.off', locale)} />
      </Screen>
    );
  }
  if (s.mode === 'error') {
    return (
      <Screen title={t('funder.plans.title', locale)} testID="screen-funder-plans-error" footer={<Button label={t('common.retry', locale)} onPress={() => void model.load()} testID="funder-plans-retry" />}>
        <Banner tone="danger" body={t(s.error ?? 'common.error.generic', locale)} />
      </Screen>
    );
  }
  // No plan of the market chosen: it is being read, or the read failed.
  const none = s.plans.length === 0;
  return (
    <Screen
      writing={s.savingCard === true}
      title={t('funder.plans.title', locale)}
      subtitle={t('funder.plans.subtitle', locale)}
      testID="screen-funder-plans"
      footer={<Button label={t(s.verified ? 'funder.next' : 'funder.verify.action', locale)} onPress={model.next} disabled={s.busy || (s.verified && !s.chosen)} testID="funder-next" />}
    >
      {!s.verified ? <Banner tone="info" body={t('funder.verify.needed', locale)} testID="funder-verify" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="funder-error" /> : null}
      {s.notice ? <Banner tone="warning" body={t(s.notice, locale)} testID="funder-notice" /> : null}
      <SegmentedControl label={t('funder.market.label', locale)} plainNames disabled={s.savingCard === true} value={s.market} onChange={(m) => void model.setMarket(m)} options={MARKETS.map((m) => ({ value: m, label: t(`funder.market.${m}`, locale), testID: `funder-market-${m}` }))} />
      {none && s.busy ? <Skeleton /> : null}
      {none && !s.busy && s.error ? <Button label={t('common.retry', locale)} variant="secondary" onPress={() => void model.load()} testID="funder-plans-retry" /> : null}
      {none && !s.busy && !s.error ? <EmptyState title={t('funder.plans.none', locale)} body="" /> : null}
      {s.plans.map((p) => (
        // The chosen plan's card is outlined; the others keep the same room, so nothing moves on a tap.
        <View key={p.planCode} style={{ borderWidth: th.borderWidth.focus, borderRadius: th.radius.lg, borderColor: p.planCode === s.chosen ? th.color.action.primary : 'transparent' }}>
        <Card testID={`funder-plan-${p.planCode}`}>
          {/* Plan names are finance's text, shown as written. */}
          <Txt variant="headline">{p.name}</Txt>
          <Txt variant="title1" tabular>
            {t('funder.plan.monthly', locale, { price: fmt(p.monthly, locale) })}
          </Txt>
          <Txt tone="secondary">{t('funder.plan.price', locale, { price: fmt(p.price, locale), months: p.termMonths })}</Txt>
          {p.includes.map((i) => (
            <Txt key={i.key}>{t(i.key, locale, i.vars)}</Txt>
          ))}
          <Choose label={t(p.planCode === s.chosen ? 'funder.plan.chosen' : 'funder.plan.choose', locale)} on={p.planCode === s.chosen} onPress={() => model.choose(p.planCode)} testID={`funder-choose-${p.planCode}`} />
        </Card>
        </View>
      ))}
      <Card testID="funder-card">
        {s.cardSaved ? <Txt>{t('funder.card.saved', locale)}</Txt> : <Button label={t('funder.card.save', locale)} variant="secondary" onPress={() => void model.saveCard()} disabled={s.busy} testID="funder-card-save" />}
      </Card>
    </Screen>
  );
}

const styles = StyleSheet.create({ choose: { alignSelf: 'stretch', flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }, chooseText: { textAlign: 'center', flexShrink: 1 } });
