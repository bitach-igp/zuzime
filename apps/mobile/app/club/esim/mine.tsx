// "My eSIMs" (T-1837): the member's eSIMs with the data and days left. A row opens its usage, one on its way the install screen.
// Edge: none yet → the plans; a failed read → Try again.
import { useEffect, useMemo } from 'react';
import { useApi } from '../../../src/api.ts';
import { useNow } from '../../../src/clock.ts';
import { Banner, Button, Card, EmptyState, ListRow, Screen, Skeleton } from '../../../src/components/index.ts';
import { t, useLocale, type Locale } from '../../../src/i18n.ts';
import { useStore } from '../../../src/model.ts';
import { useRouter } from '../../../src/navigation.ts';
import { createMineModel, type MineModel, type MineRow } from './mine.model.ts';

export default function EsimMineScreen() {
  const api = useApi();
  const router = useRouter();
  const now = useNow();
  const model = useMemo(() => createMineModel({ club: api.club, router, now }), [api, router, now]);
  return <EsimMineView model={model} />;
}

/** The state, the data left and the days left. */
function line(r: MineRow, locale: Locale): string {
  if (r.onItsWay) return t('esim.mine.preparing', locale);
  const u = r.usage;
  if (!u) return [t('esim.mine.ready', locale), t('usage.pending', locale)].join(' · ');
  // Isolated, so a Hebrew line keeps each figure beside its unit (T-1972).
  const data = `\u2068${t('usage.remaining', locale, { gb: u.remainingGb, total: u.totalGb })}\u2069`;
  if (u.expired) return [t('usage.expired', locale), data].join(' · ');
  return [t('esim.mine.ready', locale), data, u.daysLeft === 0 ? t('usage.expiresToday', locale) : t('usage.daysLeft', locale, { days: u.daysLeft })].join(' · ');
}

export function EsimMineView({ model }: { model: MineModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  const retry = () => void (s.status === 'error' ? model.load() : model.more());
  return (
    <Screen title={t('esim.mine.title', locale)} testID="screen-esim-mine">
      {s.status === 'idle' || s.status === 'loading' ? <Skeleton /> : null}
      {s.status === 'empty' ? (
        <EmptyState title={t('esim.mine.empty.title', locale)} body={t('esim.mine.empty.body', locale)} action={<Button label={t('install.none.plans', locale)} onPress={model.seePlans} testID="esim-mine-plans" />} />
      ) : null}
      {s.status === 'ready' ? (
        <Card>
          {s.rows.map((r, i) => (
            <ListRow key={r.id} title={r.title} subtitle={line(r, locale)} icon={{ name: 'smartphone', tint: 'blue' }} onPress={() => model.open(r.id)} last={i === s.rows.length - 1} testID={`esim-mine-${r.id}`} />
          ))}
        </Card>
      ) : null}
      {s.error ? <Banner tone="warning" body={t(s.error, locale)} action={{ label: t('common.retry', locale), onPress: retry }} /> : null}
      {s.status === 'ready' && s.next && !s.error ? <Button label={t('wallet.loadMore', locale)} variant="tertiary" onPress={() => void model.more()} loading={s.loadingMore} testID="esim-mine-more" /> : null}
    </Screen>
  );
}
