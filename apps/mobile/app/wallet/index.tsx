// M09 balance detail: one purse's available and on-hold amounts and its activity grouped by day, with
// a kind filter, a text search over merchant and member text (as text), and paging. T-1947: the rows are Home's (icon, when, signed
// amount) with the time only, day titles stand outside the cards, and with two purses a control picks one.
import { useEffect } from 'react';
import { View } from 'react-native';
import { Banner, Button, Card, EmptyState, ListRow, Screen, SectionTitle, SegmentedControl, Skeleton, TextField, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { activityRow, timeText } from '../(tabs)/activity.model.ts';
import { useHomeModel } from '../(tabs)/home.tsx';
import { FILTERS, fmt, purseRows, type HomeModel } from '../(tabs)/home.model.ts';

export default function WalletScreen() {
  const params = useParams();
  return <WalletView model={useHomeModel()} accountId={params['account']} />;
}

export function WalletView({ model, accountId }: { model: HomeModel; accountId: string | undefined }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  const th = useTheme();
  useEffect(() => {
    // The purse in the address is chosen before anything is read; the control chooses from then on.
    if (accountId) model.store.patch({ selectedAccountId: accountId });
    void model.load();
  }, [model, accountId]);
  if (s.mode === 'loading') {
    return (
      <Screen title={t('wallet.title', locale)} testID="screen-wallet">
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'error') {
    return (
      <Screen title={t('wallet.title', locale)} testID="screen-wallet-error" footer={<Button label={t('common.retry', locale)} onPress={() => void model.load()} testID="wallet-retry" />}>
        <Banner tone="danger" body={t(s.error ?? 'common.error.generic', locale)} />
      </Screen>
    );
  }
  const purses = purseRows(s.accounts);
  if (!purses.length) {
    return (
      <Screen title={t('wallet.title', locale)} testID="screen-wallet">
        <EmptyState title={t('wallet.empty.title', locale)} body={t('wallet.empty.body', locale)} />
      </Screen>
    );
  }
  const id = s.selectedAccountId ?? accountId;
  const purse = purses.find((p) => p.accountId === id);
  const groups = model.groups(id);
  const rows = id ? s.transactions[id] : undefined;
  const cursor = id ? s.cursors[id] : undefined;
  // Neither read nor refused yet: nothing is said about the rows.
  const unread = id ? s.unread?.[id] === true : false;
  const empty = rows ? rows.length === 0 : unread;
  return (
    <Screen title={t('wallet.title', locale)} {...(purse ? { subtitle: `${purse.currency} · ${fmt(purse.available, locale)}` } : {})} testID="screen-wallet" {...(cursor ? { footer: <Button label={t('wallet.loadMore', locale)} variant="secondary" onPress={() => void model.loadMore()} loading={s.busy} testID="wallet-more" /> } : {})}>
      {purse && purses.length > 1 ? (
        <SegmentedControl label={t('wallet.title', locale)} value={purse.accountId} onChange={(next) => void model.selectAccount(next)} options={purses.map((p) => ({ value: p.accountId, label: t(`settings.value.${p.currency}`, locale), testID: `wallet-purse-${p.currency}` }))} />
      ) : null}
      {purse?.hasHolds ? (
        <Card testID="wallet-holds">
          <Txt variant="caption" tone="secondary">
            {t('home.purse.onHold', locale)}
          </Txt>
          <Txt variant="title2" tabular>
            {fmt(purse.holds, locale)}
          </Txt>
        </Card>
      ) : null}
      <TextField label={t('wallet.search', locale)} value={s.query} onChangeText={model.setQuery} autoCorrect={false} testID="wallet-search" />
      <Card>
        {FILTERS.map((f, i) => (
          <ListRow key={f} title={t(`wallet.filter.${f}`, locale)} selected={s.filter === f} onPress={() => model.setFilter(f)} last={i === FILTERS.length - 1} testID={`wallet-filter-${f}`} />
        ))}
      </Card>
      {empty ? <EmptyState title={t('wallet.empty.title', locale)} body={t(unread ? 'home.unavailable' : 'wallet.empty.body', locale)} /> : null}
      {rows?.length && groups.length === 0 ? <Txt tone="secondary">{t('wallet.empty.filtered', locale)}</Txt> : null}
      {groups.map((g) => {
        const day = 'key' in g.label ? t(g.label.key, locale) : g.label.date;
        return (
          <View key={g.day} testID={`wallet-day-${g.day}`} style={{ gap: th.space[2] }}>
            {day ? <SectionTitle title={day} small /> : null}
            <Card>
              {g.items.map((tx) => (
                <ListRow key={tx.id} {...activityRow(tx, locale, timeText(tx.at))} onPress={() => router.push(`/wallet/transaction?id=${encodeURIComponent(tx.id)}&account=${encodeURIComponent(id ?? '')}`)} testID={`wallet-tx-${tx.id}`} />
              ))}
            </Card>
          </View>
        );
      })}
    </Screen>
  );
}
