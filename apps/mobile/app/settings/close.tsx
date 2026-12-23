// M34 close account (T-0526): each purse's balance and where its refund goes, then "Refund … and close"
// (or "Close account" when there is nothing to refund), with a passkey. While refunds are on their way it
// shows them; a block says why. Reached from "Close account", the last control of Settings (T-1945).
import { useEffect, useMemo } from 'react';
import { useWindowDimensions } from 'react-native';
import { fromWire, uuidv7 } from '@zuz/domain';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { Words } from '../../src/components/ListRow.tsx';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { amountsText, blockedBody, createCloseModel, fmt, offersPayout, phaseOf, refundPlan, type CloseModel } from './close.model.ts';

export function useCloseModel(): CloseModel {
  const api = useApi();
  return useMemo(() => createCloseModel({ closure: api.closure, status: api.status, newKey: uuidv7 }), [api]);
}

export default function CloseScreen() {
  return <CloseView model={useCloseModel()} />;
}

export function CloseView({ model }: { model: CloseModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  const th = useTheme();
  const { width } = useWindowDimensions();
  // The points a line has in a card of a screen, for an amount that must stay whole (T-1954).
  const room = width - 2 * th.layout.gutter.mobile - 2 * th.space[4];
  useEffect(() => void model.load(), [model]);

  const c = s.closure;
  // Closed ends the flow (T-1958); signing out is a separate matter.
  const leave = useFlowEnd(c && phaseOf(c) === 'closed' ? { href: FLOW_HOME } : {});
  if (!c) {
    return (
      <Screen title={t('close.title', locale)} testID="screen-close">
        {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="close-error" /> : <Skeleton />}
      </Screen>
    );
  }

  const phase = phaseOf(c);
  const plan = refundPlan(c);
  const payout = offersPayout(c, s.payoutsOn === true);
  const footer =
    phase === 'refund_first' ? (
      <Button label={t('close.refundAndClose', locale, { amounts: amountsText(plan, locale) })} variant="destructive" onPress={() => void model.close()} loading={s.busy} testID="close-refund" wholeNumbers />
    ) : phase === 'empty' ? (
      <Button label={t('close.close', locale)} variant="destructive" onPress={() => void model.close()} loading={s.busy} testID="close-confirm" />
    ) : phase === 'refunding' ? (
      <Button label={t('close.check', locale)} variant="secondary" onPress={() => void model.load()} testID="close-check" />
    ) : phase === 'closed' ? (
      <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" />
    ) : undefined;

  return (
    <Screen writing={s.busy} title={t('close.title', locale)} subtitle={t('close.subtitle', locale)} testID="screen-close" {...(footer ? { footer } : {})}>
      {s.needsStepUp ? <Banner tone="info" body={t('close.stepUp', locale)} testID="close-stepup" /> : null}
      {s.notice ? <Banner tone="info" body={t(s.notice.key, locale, s.notice.vars)} testID="close-notice" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="close-error" /> : null}
      {phase === 'closed' ? <Banner tone="success" body={t('close.closed', locale)} testID="close-closed" /> : null}
      {phase === 'blocked' && c.blockedReason ? <Banner tone="warning" body={t(blockedBody(c.blockedReason, payout), locale)} testID="close-blocked" /> : null}
      {payout ? <Button label={t('close.payout', locale)} onPress={() => router.push('/payout/new')} testID="close-payout" /> : null}
      {phase === 'refunding' ? <Banner tone="info" body={t('close.refunding', locale, { amounts: amountsText(c.refunds.map((r) => fromWire(r.amount)), locale) })} testID="close-refunding" wholeNumbers /> : null}

      {phase !== 'closed' ? (
        <Card testID="close-balances">
          {c.balances.map((b) => (
            <Words key={b.currency} room={room} testID={`close-balance-${b.currency}`} text={t('close.balance', locale, { currency: b.currency, amount: fmt(fromWire(b.available), locale) })} />
          ))}
          {phase === 'refund_first' ? plan.map((m) => <Words key={m.currency} room={room} tone="secondary" testID={`close-plan-${m.currency}`} text={t('close.refundTo', locale, { amount: fmt(m, locale) })} />) : null}
          {phase === 'empty' ? <Txt tone="secondary" testID="close-empty">{t('close.empty', locale)}</Txt> : null}
        </Card>
      ) : null}

      {c.refunds.length ? (
        <Card testID="close-refunds">
          {c.refunds.map((r) => (
            <Words key={r.id} room={room} testID={`close-refund-${r.id}`} text={t(`close.refund.${r.state}`, locale, { amount: fmt(fromWire(r.amount), locale) })} />
          ))}
        </Card>
      ) : null}
    </Screen>
  );
}
