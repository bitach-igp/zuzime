// M26 eSIM plans + checkout confirm. Edge: device not eSIM-capable; empty; feature off.
import { useContext, useEffect, useMemo } from 'react';
import { format, type Money } from '@zuz/domain';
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
import { ConsentGateContext } from '../../src/consent.ts';
import { createRefusals } from '../../src/refusals.ts';
import { createEsimModel, heldPurchases, type EsimModel, type HeldOrder, type Receipt } from './esim.model.ts';
import { uuidv7 } from '@zuz/domain';

export function useEsimModel(): EsimModel {
  const api = useApi();
  const device = useDevice();
  const opener = useOpener();
  const router = useRouter();
  const now = useNow();
  const session = useSession();
  const gate = useContext(ConsentGateContext);
  const locale = useLocale();
  return useMemo(
    () => createEsimModel({ refusals: createRefusals({ gate, router, locale }), club: api.club, device, opener, router, now, newKey: uuidv7, member: () => subjectOf(session.accessToken()) ?? '' }),
    [api, device, opener, router, now, session, gate, locale],
  );
}

export default function EsimPlansScreen() {
  return <EsimPlansView model={useEsimModel()} />;
}

/** Says the amount charged when it is not the price that was shown. */
function ChargeChanged({ charged }: { charged: Money }) {
  const locale = useLocale();
  return <Banner tone="warning" body={t('esim.receipt.changed', locale, { price: format(charged, intlLocale(locale)) })} testID="esim-charge-changed" />;
}

export function EsimReceipt({ receipt }: { receipt: Receipt }) {
  const locale = useLocale();
  return (
    <>
      {receipt.changed ? <ChargeChanged charged={receipt.charged} /> : null}
      <Card testID="esim-receipt">
        <ListRow title={t('esim.receipt.paid', locale)} trailing={format(receipt.charged, intlLocale(locale))} />
        <ListRow title={t('esim.receipt.credit', locale)} trailing={format(receipt.credit, intlLocale(locale))} last />
      </Card>
    </>
  );
}

export function EsimPlansView({ model }: { model: EsimModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.loadPlans(), [model]);
  useEffect(() => model.attach(), [model]);
  useEffect(() => void model.findMine(), [model]);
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
      {held.orders.map((h) => (h.unseen && h.order.receipt?.changed ? <ChargeChanged key={h.order.id} charged={h.order.receipt.charged} /> : null))}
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
        {s.error ? <Banner tone="danger" body={t(s.error, locale, s.errorVars)} /> : null}
        {s.priceNow ? <Banner tone="warning" body={t('esim.price.changed', locale, { price: format(s.priceNow, intlLocale(locale)) })} testID="esim-price-now" /> : null}
        {s.order?.receipt?.changed ? <ChargeChanged charged={s.order.receipt.charged} /> : null}
        <Card>
          <ListRow title={t(c.creditApplied ? 'checkout.fullPrice' : 'checkout.price', locale)} trailing={format(c.plan.price, intlLocale(locale))} />
          <ListRow title={t('checkout.total', locale)} trailing={format(c.total, intlLocale(locale))} last />
        </Card>
        {c.creditApplied ? <Txt tone="secondary">{t(c.total.minor === 0n ? 'esim.credit.badge' : 'esim.credit.part', locale)}</Txt> : null}
        {s.busy ? <Txt tone="secondary">{t('checkout.buying', locale)}</Txt> : null}
      </Screen>
    );
  }

  return (
    <Screen title={t('esim.title', locale)} subtitle={t('esim.subtitle', locale)} testID="screen-esim-plans">
      {bought}
      {s.hasEsims !== false || held.orders.length ? (
        <Card>
          <ListRow title={t('esim.mine.title', locale)} icon={{ name: 'smartphone', tint: 'green' }} onPress={model.openMine} testID="esim-mine" last />
        </Card>
      ) : null}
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
      {/* Said of a purchase whose plans were read again (T-2226). */}
      {s.status !== 'error' && s.error ? <Banner tone="danger" body={t(s.error, locale)} /> : null}
      {s.status === 'ready' && s.credit && s.credit.remaining > 0 ? <Badge label={t('esim.credit.left', locale, { n: s.credit.remaining, unit: s.credit.unit })} tone="success" /> : null}
      {s.status === 'ready' ? (
        <Card>
          {s.plans.map((p, i) => {
            const after = p.priceAfterCredit;
            const covered = after ? t(after.minor === 0n ? 'esim.credit.badge' : 'esim.credit.part', locale) : undefined;
            const price = after ? (after.minor === 0n ? t('esim.row.free', locale) : format(after, intlLocale(locale))) : format(p.price, intlLocale(locale));
            const full = after ? t('esim.row.fullPrice', locale, { price: format(p.price, intlLocale(locale)) }) : undefined;
            // Isolated, so a Hebrew line keeps the figure beside its unit, apart from the days (T-1972).
            const data = p.dataGb ? `\u2068${t('esim.row.data', locale, { gb: p.dataGb })}\u2069` : undefined;
            const subtitle = [data, p.days ? t('esim.row.days', locale, { days: p.days }) : undefined, covered, full].filter(Boolean).join(' · ');
            // The row's spoken name does not take in the figure at its end, so the price to pay is named there too.
            const spoken = after ? [p.title, subtitle, after.minor === 0n ? price : t('esim.row.after', locale, { price })].join('. ') : undefined;
            return (
              <ListRow
                key={p.sku}
                title={p.title}
                icon={{ name: 'smartphone', tint: 'blue' }}
                subtitle={subtitle}
                trailing={price}
                {...(spoken ? { accessibilityLabel: spoken } : {})}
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
