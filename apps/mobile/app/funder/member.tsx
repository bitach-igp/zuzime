// P06 child detail (T-0538): this month's spend by category as bars, in dollars with shekels one tap away, the recent
// transactions in plain words, and the member's cards with Controls (P09). No names or notes from P2P: the API sends none.
import { useEffect, useMemo } from 'react';
import { Platform, View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { Avatar, Banner, Button, Card, EmptyState, ListRow, Screen, SectionTitle, Skeleton, Txt } from '../../src/components/index.ts';
import { isRtl, t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { finish, useParams, useRouter } from '../../src/navigation.ts';
import { useSession } from '../../src/session.ts';
import { useTheme } from '../../src/theme.ts';
import { partyIdOf } from '../pay/pay.model.ts';
import { isolate, oneLine } from '../(tabs)/home.model.ts';
import { fmt } from './plans.model.ts';
import { createMemberModel, type MemberModel, type Row } from './member.model.ts';
import { rowIcon } from '../(tabs)/activity.model.ts';
import { cardName } from '../card/card.model.ts';
import type { Transaction } from '../../src/api.ts';

/** The tile of a row, as activity rows are drawn (T-1947): from its title's kind and its direction. */
const iconOf = (r: Row) => rowIcon({ kind: r.title.split('.')[2], direction: r.out ? 'out' : 'in' } as Transaction);

export default function MemberScreen() {
  const api = useApi();
  const router = useRouter();
  const id = useParams()['id'] ?? '';
  const me = partyIdOf(useSession().accessToken());
  const model = useMemo(() => createMemberModel({ funder: api.funder, router, ...(me ? { me } : {}) }, id), [api, router, id, me]);
  return <MemberView model={model} />;
}

export function MemberView({ model }: { model: MemberModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  const router = useRouter();
  useEffect(() => void model.load(), [model]);
  // On native a row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: isRtl(locale) ? ('rtl' as const) : ('ltr' as const) } : null;

  if (s.mode === 'loading') {
    return (
      <Screen title={t('member.title', locale)} testID="screen-member">
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'off') {
    return (
      <Screen title={t('member.title', locale)} testID="screen-member-off">
        <EmptyState title={t('funder.off.title', locale)} body={t('family.off', locale)} />
      </Screen>
    );
  }
  if (s.mode === 'error') {
    return (
      <Screen
        title={t('member.title', locale)}
        testID="screen-member-error"
        footer={
          <>
            <Button label={t('common.retry', locale)} onPress={() => void model.load()} testID="member-retry" />
            <Button label={t('family.title', locale)} variant="tertiary" onPress={() => finish(router, '/funder/family')} testID="member-leave" />
          </>
        }
      >
        <Banner tone="danger" body={t(s.error ?? 'common.error.generic', locale)} />
      </Screen>
    );
  }
  const other = s.shown === 'USD' ? 'ILS' : 'USD';
  return (
    <Screen title={isolate(oneLine(s.name))} headerEnd={<Avatar name={s.name} tone="pink" testID="member-avatar" />} testID="screen-member">
      <Card testID="member-spend">
        <SectionTitle title={t('member.spend.title', locale)} action={{ label: t('family.showIn', locale, { currency: other }), onPress: model.toggleCurrency, testID: 'member-currency' }} />
        {s.bars.length === 0 ? <Txt tone="secondary">{t('member.spend.none', locale)}</Txt> : null}
        {s.bars.map((b) => (
          <View key={b.category} testID={`member-bar-${b.category}`} style={{ gap: th.space[1] }}>
            <Txt>
              {t(`member.category.${b.category}`, locale)} · {fmt(b.amount, locale)}
            </Txt>
            <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[{ flexDirection: 'row', backgroundColor: th.color.bg.sunken, borderRadius: th.radius.full }, webDirection]}>
              <View style={{ height: th.space[2], width: `${Math.max(b.percent, 2)}%`, backgroundColor: th.color.action.primary, borderRadius: th.radius.full }} />
            </View>
          </View>
        ))}
      </Card>
      {s.cards.length ? (
        <Card testID="member-cards">
          <SectionTitle title={t('member.cards.title', locale)} />
          {s.cards.map((c, i) => (
            <ListRow key={c.id} title={cardName(c, locale, 'member.card')} subtitle={t(`member.card.${c.status === 'frozen' ? 'frozen' : 'active'}`, locale)} icon={{ name: 'credit-card', tint: c.status === 'frozen' ? 'pink' : 'blue' }} onPress={() => model.openControls(c.id)} last={i === s.cards.length - 1} testID={`member-card-${c.id}`} />
          ))}
        </Card>
      ) : null}
      <Card testID="member-transactions">
        <SectionTitle title={t('member.tx.title', locale)} />
        {s.rows.length === 0 ? <Txt tone="secondary">{t('member.tx.none', locale)}</Txt> : null}
        {s.rows.map((r, i) => (
          <ListRow key={r.id} title={t(r.title, locale)} subtitle={t(`tx.state.${r.state}`, locale)} icon={iconOf(r)} trailing={`\u2066${fmt(r.amount, locale)}\u2069`} {...(r.out ? {} : { amountTone: 'in' as const })} last={i === s.rows.length - 1} testID={`member-tx-${r.id}`} />
        ))}
      </Card>
    </Screen>
  );
}
