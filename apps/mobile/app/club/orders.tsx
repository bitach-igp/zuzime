// Add-on order history (T-1838): every order with its date, what was paid, the credit used and its state in words.
// Edge: none yet → the add-ons; a failed read → Try again.
import { useEffect, useMemo } from 'react';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, EmptyState, ListRow, Screen, Skeleton } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { createOrdersModel, orderText, type OrdersModel } from './orders.model.ts';

export default function ClubOrdersScreen() {
  const api = useApi();
  const router = useRouter();
  const model = useMemo(() => createOrdersModel({ club: api.club, router }), [api, router]);
  return <OrdersView model={model} />;
}

export function OrdersView({ model }: { model: OrdersModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  const retry = () => void (s.status === 'error' ? model.load() : model.more());
  return (
    <Screen title={t('orders.title', locale)} testID="screen-club-orders">
      {s.status === 'idle' || s.status === 'loading' ? <Skeleton /> : null}
      {s.status === 'empty' ? (
        <EmptyState title={t('orders.empty.title', locale)} body={t('orders.empty.body', locale)} action={<Button label={t('orders.empty.action', locale)} onPress={model.seeAddons} testID="orders-addons" />} />
      ) : null}
      {s.status === 'ready' ? (
        <Card>
          {s.rows.map((r, i) => {
            const { title, subtitle, trailing } = orderText(r, locale);
            return (
              <ListRow
                key={r.id}
                title={title}
                subtitle={subtitle}
                {...(trailing ? { trailing } : {})}
                // The spoken name does not take in the figure at a row's end by itself.
                {...(r.to ? { onPress: () => model.open(r.id), accessibilityLabel: [title, subtitle, trailing].filter(Boolean).join('. ') } : {})}
                last={i === s.rows.length - 1}
                testID={`order-${r.id}`}
              />
            );
          })}
        </Card>
      ) : null}
      {s.error ? <Banner tone="warning" body={t(s.error, locale)} action={{ label: t('common.retry', locale), onPress: retry }} /> : null}
      {s.status === 'ready' && s.next && !s.error ? <Button label={t('wallet.loadMore', locale)} variant="tertiary" onPress={() => void model.more()} loading={s.loadingMore} testID="orders-more" /> : null}
    </Screen>
  );
}
