// The member's payouts, newest first (T-1776, REQ-PO-002). The name is member-typed text, shown as text.
import { useEffect, useMemo } from 'react';
import { format, fromWire } from '@zuz/domain';
import { useApi } from '../../src/api.ts';
import { Button, Card, ListRow, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { intlLocale, t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { createPayoutListModel, stateKey, whenText } from './payout.model.ts';

export default function PayoutListScreen() {
  const api = useApi();
  const model = useMemo(() => createPayoutListModel({ payouts: api.payouts }), [api]);
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  useEffect(() => void model.load(), [model]);
  const create = <Button label={t('payout.list.new', locale)} onPress={() => router.push('/payout/new')} testID="payout-new" />;

  return (
    <Screen title={t('payout.list.title', locale)} testID="screen-payout-list" {...(s.mode === 'ready' ? { footer: create } : {})}>
      {s.mode === 'loading' ? <Skeleton /> : null}
      {s.mode === 'off' ? <Txt>{t('payout.off', locale)}</Txt> : null}
      {s.mode === 'error' ? (
        <>
          <Txt>{t('common.error.generic', locale)}</Txt>
          <Button label={t('common.retry', locale)} onPress={() => void model.load()} testID="payout-retry" />
        </>
      ) : null}
      {s.mode === 'ready' && !s.items.length ? <Txt>{t('payout.list.empty', locale)}</Txt> : null}
      {s.items.length ? (
        <Card>
          {s.items.map((p, i) => {
            const state = t(stateKey(p.state), locale);
            const amount = format(fromWire(p.amount), intlLocale(locale));
            const when = whenText(p.createdAt, locale);
            return (
              <ListRow
                key={p.id}
                title={p.payee.name}
                subtitle={`${state} · ${when}`}
                trailing={amount}
                accessibilityLabel={`${p.payee.name}. ${state}. ${amount}. ${when}`}
                onPress={() => router.push(`/payout/${encodeURIComponent(p.id)}`)}
                last={i === s.items.length - 1}
                testID={`payout-row-${p.id}`}
              />
            );
          })}
        </Card>
      ) : null}
      {s.moreFailed ? <Txt>{t('common.error.generic', locale)}</Txt> : null}
      {s.next ? <Button label={t('payout.list.more', locale)} variant="secondary" onPress={() => void model.more()} loading={s.busy} testID="payout-more" /> : null}
    </Screen>
  );
}
