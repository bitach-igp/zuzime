// M26 eSIM plans + checkout confirm. Edge: device not eSIM-capable; empty; feature off.
import { useEffect, useMemo } from 'react';
import { format } from '@zuz/domain';
import { subjectOf, useApi } from '../../src/api.ts';
import { useSession } from '../../src/session.ts';
import { Badge, Banner, Button, Card, EmptyState, ListRow, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { useNow } from '../../src/clock.ts';
import { useDevice } from '../../src/device.ts';
import { intlLocale, t, useLocale } from '../../src/i18n.ts';
import { useOpener } from '../../src/linking.ts';
import { useStore } from '../../src/model.ts';
import { unansweredAsks } from '../../src/unanswered-asks.ts';
import { useRouter } from '../../src/navigation.ts';
import { useFlowEnd } from '../../src/flow-end.ts';
import { createEsimModel, creditCover, heldPurchases, type EsimModel, type HeldOrder } from './esim.model.ts';
import { uuidv7 } from '@zuz/domain';

export function useEsimModel(): EsimModel {
  const api = useApi();
  const device = useDevice();
  const opener = useOpener();
  const router = useRouter();
  const now = useNow();
  const session = useSession();
  return useMemo(
    () => createEsimModel({ club: api.club, esim: api.esim, device, opener, router, now, newKey: uuidv7, member: () => subjectOf(session.accessToken()) ?? '' }),
    [api, device, opener, router, now, session],
  );
}

export default function EsimPlansScreen() {
  return <EsimPlansView model={useEsimModel()} />;
}

export function EsimPlansView({ model }: { model: EsimModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.loadPlans(), [model]);
  useEffect(() => model.attach(), [model]);
  // While the purchase is out, back waits for its answer (T-1958).
  useFlowEnd(s.busy ? { href: '/club', blocked: true } : {});
  const held = useStore(heldPurchases);
  useStore(unansweredAsks.store);
  const open = s.busy ? undefined : model.openLine();
  const installable = s.busy ? [] : held.orders.filter((h) => h.order.installUrl);
  /** The plan, and which purchase of it when more than one is held, the first one asked for being 1. */
  const heldName = (h: HeldOrder, plan: string): string => {
    const same = held.orders.filter((o) => o.order.plan === plan);
    return same.length > 1 ? t('esim.late.nth', locale, { plan, n: same.length - same.indexOf(h) }) : plan;
  };
  const late = model.lateWords();
  const bought = (
    <>
      {held.orders.some((h) => h.unseen) ? <Banner tone="success" body={t('esim.late.bought', locale)} testID="esim-late" /> : null}
      {late
        .filter((w) => w.word !== 'esim.was.bought')
        .map((w) => {
          const title = s.plans.find((p) => p.sku === w.sku)?.title;
          return <Banner key={w.id} tone="warning" {...(title ? { title } : {})} body={t(w.word, locale)} testID="esim-unconfirmed" />;
        })}
      {open ? <Banner tone="warning" body={t(open === 'this' ? 'esim.noAnswer' : 'esim.noAnswer.other', locale)} testID="esim-unanswered" /> : null}
      {installable.length ? (
        <Card>
          {installable.map((h, i) => (
            <ListRow key={h.order.id} title={t('esim.late.install', locale)} {...(h.order.plan ? { subtitle: heldName(h, h.order.plan) } : {})} icon={{ name: 'qr-code', tint: 'green' }} onPress={() => model.openOrder(h.order.id)} last={i === installable.length - 1} testID={`esim-held-${h.order.id}`} />
          ))}
        </Card>
      ) : null}
    </>
  );

  if (s.checkout) {
    const c = s.checkout;
    return (
      <Screen
        title={t('checkout.title', locale)}
        subtitle={c.plan.title}
        testID="screen-esim-checkout"
        footer={
          <>
            <Button label={t(c.creditApplied && c.total.minor === 0n ? 'checkout.buyFree' : 'checkout.buy', locale)} onPress={() => void model.buy()} loading={s.busy} testID="esim-buy" />
            <Button label={t('common.back', locale)} variant="tertiary" onPress={model.clearSelection} disabled={s.busy} />
          </>
        }
      >
        {bought}
        {s.error ? <Banner tone="danger" body={t(s.error, locale)} /> : null}
        <Card>
          <ListRow title={t('checkout.price', locale)} trailing={format(c.plan.price, intlLocale(locale))} />
          {c.credit ? <ListRow title={t('checkout.credit', locale, { n: c.units ?? '', unit: s.credit?.unit ?? 'GB' })} trailing={`-${format(c.credit, intlLocale(locale))}`} /> : null}
          <ListRow title={t('checkout.total', locale)} trailing={format(c.total, intlLocale(locale))} last />
        </Card>
        {c.unstated !== undefined ? (
          <Txt tone="secondary" testID="checkout-credit-unstated">
            {t('checkout.credit.unstated', locale, { n: c.unstated, unit: s.credit?.unit ?? 'GB' })}
          </Txt>
        ) : null}
        {s.busy ? <Txt tone="secondary">{t('checkout.buying', locale)}</Txt> : null}
      </Screen>
    );
  }

  return (
    <Screen title={t('esim.title', locale)} subtitle={t('esim.subtitle', locale)} testID="screen-esim-plans">
      {bought}
      {s.status === 'loading' ? <Skeleton /> : null}
      {s.notCapable ? <Banner tone="warning" title={t('esim.notCapable.title', locale)} body={t('esim.notCapable.body', locale)} testID="esim-not-capable" /> : null}
      {s.status === 'empty' ? (
        <EmptyState
          title={t('esim.empty.title', locale)}
          body={t('esim.empty.body', locale)}
          action={<Button label={t('common.retry', locale)} variant="secondary" onPress={() => void model.loadPlans()} testID="esim-empty-retry" />}
        />
      ) : null}
      {s.status === 'error' && s.error ? <Banner tone="warning" body={t(s.error, locale)} action={{ label: t('common.retry', locale), onPress: () => void model.loadPlans() }} /> : null}
      {s.status === 'ready' && s.credit && s.credit.remaining > 0 ? <Badge label={t('esim.credit.left', locale, { n: s.credit.remaining, unit: s.credit.unit })} tone="success" /> : null}
      {s.status === 'ready' ? (
        <Card>
          {s.plans.map((p, i) => {
            const cover = creditCover(p, s.credit?.remaining ?? 0);
            const covered = cover ? t(cover.whole ? 'esim.credit.badge' : 'esim.credit.part', locale) : undefined;
            // Isolated, so a Hebrew line keeps the figure beside its unit, apart from the days (T-1972).
            const data = p.dataGb ? `\u2068${t('esim.row.data', locale, { gb: p.dataGb })}\u2069` : undefined;
            return (
              <ListRow
                key={p.sku}
                title={p.title}
                icon={{ name: 'smartphone', tint: 'blue' }}
                subtitle={[data, p.days ? t('esim.row.days', locale, { days: p.days }) : undefined, covered].filter(Boolean).join(' · ')}
                trailing={cover?.whole ? t('esim.row.free', locale) : format(p.price, intlLocale(locale))}
                onPress={() => model.select(p.sku)}
                testID={`plan-${p.sku}`}
                last={i === s.plans.length - 1}
              />
            );
          })}
        </Card>
      ) : null}
    </Screen>
  );
}
