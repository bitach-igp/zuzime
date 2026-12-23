// M15 confirm: one Idempotency-Key per sheet, kept through the passkey step-up and a retry, so a double
// tap is one transfer. A held first payment shows the hold banner with cancel. When the recipient
// receives another currency, the sheet shows what they receive from the server's preview, and the sent
// sheet shows both amounts from the transfer itself (T-0516). T-0530: the sheet names the recipient as the API
// resolved them ("Avi E.", or "a Zuz member"), never by id. T-1185: the context block is left out when the wizard's `who` step collected it.
// T-1186: with the wizard on the old context card never shows (the `who` screen asks all five), the sheet gives a one-line summary of the steps, and a conflict on the key shows a calm notice.
import { useEffect, useState } from 'react';
import { Banner, Button, Card, ListRow, Screen, TextField, Txt } from '../../src/components/index.ts';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { t, useLocale, type CopyKey } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { PerDiemNotice, usePayModel } from './index.tsx';
import { CONTEXT_CATEGORIES, CONTEXT_CONNECTION_MAX, convertedTo, formatMoney, fromPerDiem, parseAmount, recipientLabel, type PayModel } from './pay.model.ts';

/** When a send still on its way is read again, counted from when the sheet first shows it. */
export const ASK_AGAIN_MS = [3000, 10_000, 30_000] as const;
/** A state outside these reads as `pending`. */
const NOT_PENDING = ['settled', 'returned', 'failed', 'cancelled', 'held', 'in_review'];

export default function ConfirmScreen() {
  return <ConfirmView model={usePayModel()} />;
}

export function ConfirmView({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => {
    void model.load();
    model.openConfirm();
    void model.resolveRecipient();
    void model.previewSend();
    void model.loadContext().then(() => model.loadOrganizations());
    // The source in the address is checked against the member's list again.
    if (fromPerDiem(model.store.get())) void model.loadPerDiems();
    return () => model.closeConfirm();
  }, [model]);
  const parsed = parseAmount(s.amountText, s.currency);
  const amount = 'amount' in parsed ? formatMoney(parsed.amount, locale) : s.amountText;
  const held = s.result?.state === 'pending_hold';
  const done = s.result !== undefined && !held;
  const orgName = s.who.organizations.items.find((o) => o.id === s.who.organizationId)?.name;
  const summary = s.who.enabled && s.who.collected && s.context.category !== undefined && s.who.basis !== undefined ? [s.who.name.trim(), t(`profile.category.${s.context.category}`, locale), t(`pay.basis.${s.who.basis}`, locale), orgName, amount].filter((x): x is string => !!x).join(' · ') : undefined;
  const orgs = s.who.organizations;
  const orgBlocked = s.who.enabled && s.who.collected && !done && !held && (orgs.status === 'failed' || (orgs.status === 'ready' && orgs.items.length === 0));
  const account = fromPerDiem(s);
  const row = account ? s.perDiems?.find((r) => r.enrolmentId.toLowerCase() === s.source!.toLowerCase()) : undefined;
  const kept = s.lock && s.lock.state !== 'signed_out' ? s.lock.kept : undefined;
  /** This sheet's per-diem send is out: nothing more is sent from it. */
  const over = account && s.diemOver === true;
  const shown = account && kept?.outcome.kind === 'sent' ? (s.diemNow?.[kept.outcome.send.id] ?? kept.outcome.send) : undefined;
  const awaited = shown && !NOT_PENDING.includes(shown.state) ? shown.id : undefined;
  const [stopped, setStopped] = useState(false);
  useEffect(() => {
    setStopped(false);
    if (!awaited) return;
    const timers = ASK_AGAIN_MS.map((ms, i) => setTimeout(() => void Promise.resolve(model.diemAsk(awaited)).then(() => i === ASK_AGAIN_MS.length - 1 && setStopped(true)), ms));
    return () => timers.forEach(clearTimeout);
  }, [model, awaited]);
  // T-1957: an address that was spent, or has no amount, offers no send.
  const nothing = s.result === undefined && !over && !('amount' in parsed);
  // A send on its way holds back; an answered or an empty sheet leaves for Home; after a refusal back is the step before.
  const leave = useFlowEnd(s.busy ? { href: FLOW_HOME, blocked: true } : s.result !== undefined || over || nothing ? { href: FLOW_HOME } : {});
  // Done closes the answer shown with it, when this sheet's send made it.
  const close = async () => {
    if (over && kept && kept.outcome === s.diemMine && !(await model.diemDismiss(kept.id))) return;
    leave();
  };
  // The source that cannot pay is said where it would be named, with the ways on. Nothing else is tried.
  const sourceProblem: CopyKey | undefined =
    !account || over || nothing || s.result !== undefined ? undefined : row?.reach === 'no' ? 'pay.perDiem.cannotPay' : row ? undefined : s.perDiemList === 'failed' ? 'pay.perDiem.listFailed' : s.perDiemList === 'ready' ? 'pay.perDiem.gone' : undefined;
  const doneButton = <Button label={t('common.done', locale)} onPress={() => void close()} testID="flow-done" />;
  const willReceive = done ? undefined : convertedTo(s.preview);
  const received = done ? convertedTo(s.result) : undefined;
  return (
    <Screen
      title={t('pay.confirm.title', locale)}
      {...(nothing ? {} : { subtitle: t('pay.confirm.body', locale, { amount, to: recipientLabel(s, locale) }) })}
      testID="screen-pay-confirm"
      footer={
        held ? (
          <>
            {doneButton}
            <Button label={t('pay.hold.cancel', locale)} variant="destructive" onPress={() => void model.cancelHold()} loading={s.busy} testID="confirm-cancel-hold" />
          </>
        ) : done || over || nothing ? (
          doneButton
        ) : (
          <Button label={t('pay.confirm.send', locale, { amount })} onPress={() => void model.send()} loading={s.busy} disabled={account && (kept !== undefined || s.perDiemList !== 'ready' || !row || row.reach === 'no')} testID="confirm-send" />
        )
      }
    >
      <PerDiemNotice
        model={model}
        onDismissed={(outcome) => {
          // Only this sheet's own send ends the sheet; after another payment's, this one is still to be sent.
          if (outcome === model.store.get().diemMine && outcome.kind !== 'nothing_sent') leave();
        }}
      />
      {stopped && awaited ? <Banner tone="info" body={t('pay.perDiem.stillPending', locale)} testID="confirm-still-pending" /> : null}
      {row ? (
        <Txt tone="secondary" testID="confirm-source">
          {t('pay.perDiem.from', locale, { institution: `\u2068${row.institutionName}\u2069` })}
        </Txt>
      ) : null}
      {account && !row && !sourceProblem && !over && !nothing && s.result === undefined ? (
        <Txt tone="secondary" testID="confirm-source">
          {t('pay.perDiem.asking', locale)}
        </Txt>
      ) : null}
      {sourceProblem ? (
        <>
          <Banner tone="warning" body={t(sourceProblem, locale)} testID={`confirm-source-${s.perDiemList === 'failed' ? 'failed' : row ? 'unreachable' : 'gone'}`} />
          {s.perDiemList === 'failed' ? <Button label={t('pay.perDiem.retry', locale)} variant="secondary" onPress={() => void model.loadPerDiems()} testID="confirm-source-retry" /> : null}
          <Button label={t('pay.perDiem.chooseSource', locale)} variant="secondary" onPress={model.chooseSource} testID="confirm-source-choose" />
        </>
      ) : null}
      {nothing ? <Banner tone="info" body={t(s.unanswered ? 'pay.amount.unanswered' : s.unchecked ? 'pay.unchecked' : 'pay.confirm.nothing', locale)} testID="confirm-nothing" /> : null}
      {s.needsStepUp ? <Banner tone="info" body={t('pay.confirm.stepUp', locale)} testID="confirm-stepup" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="confirm-error" /> : null}
      {s.error?.key === 'pay.who.refused' ? <Button label={t('pay.who.back', locale)} variant="secondary" onPress={model.backToWho} testID="confirm-back-to-who" /> : null}
      {orgBlocked ? (
        <>
          <Banner tone="warning" body={t(orgs.status === 'failed' ? 'pay.org.failed' : 'pay.org.empty', locale)} testID="confirm-org-unavailable" />
          <Button label={t('pay.org.retry', locale)} variant="secondary" onPress={() => void model.loadOrganizations()} testID="confirm-org-retry" />
        </>
      ) : null}
      {summary && !done && !held ? (
        <Txt variant="caption" tone="secondary" testID="confirm-summary">
          {summary}
        </Txt>
      ) : null}
      {s.notice ? <Banner tone="success" body={t(s.notice.key, locale, s.notice.vars)} testID="confirm-notice" /> : null}
      {held && s.result?.holdReleasesAt ? <Banner tone="warning" body={t('pay.hold.banner', locale, { until: new Date(s.result.holdReleasesAt).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US') })} testID="confirm-hold" /> : null}
      {willReceive ? (
        <Card testID="confirm-receives">
          <Txt variant="headline">{t('pay.confirm.receives', locale, { received: formatMoney(willReceive, locale) })}</Txt>
          {s.preview?.rate ? (
            <Txt variant="caption" tone="secondary">
              {t('pay.confirm.rate', locale, { rate: s.preview.rate })}
            </Txt>
          ) : null}
        </Card>
      ) : null}
      {received && s.result ? (
        <Card testID="confirm-both">
          <Txt variant="caption" tone="secondary">
            {t('pay.confirm.youSent', locale)}
          </Txt>
          <Txt variant="headline">{formatMoney(s.result.amount, locale)}</Txt>
          <Txt variant="caption" tone="secondary">
            {t('pay.confirm.theyReceived', locale)}
          </Txt>
          <Txt variant="headline">{formatMoney(received, locale)}</Txt>
        </Card>
      ) : null}
      {s.context.enabled && !s.who.enabled && !done && !held ? (
        <Card testID="confirm-context">
          <Txt variant="headline">{t('pay.context.title', locale)}</Txt>
          <Txt variant="caption" tone="secondary">
            {t(s.context.required ? 'pay.context.required' : 'pay.context.optional', locale)}
          </Txt>
          <Txt variant="caption" tone="secondary">
            {t('pay.context.category', locale)}
          </Txt>
          {CONTEXT_CATEGORIES.map((c, i) => (
            <ListRow key={c} title={t(`profile.category.${c}`, locale)} {...(s.context.category === c ? { trailing: '✓' } : {})} onPress={() => model.setContextCategory(c)} accessibilityState={{ selected: s.context.category === c }} accessibilityLabel={t(`profile.category.${c}`, locale)} testID={`context-category-${c}`} last={i === CONTEXT_CATEGORIES.length - 1} />
          ))}
          {s.context.problem === 'category' ? (
            <Txt variant="caption" tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
              {t('pay.context.problem.category', locale)}
            </Txt>
          ) : null}
          {/* The sender's own words about someone else: plain text, one line, shown only as text. */}
          <TextField label={t('pay.context.connection.label', locale)} helper={t('pay.context.connection.helper', locale)} value={s.context.israelConnection} onChangeText={model.setContextConnection} maxLength={CONTEXT_CONNECTION_MAX} {...(s.context.problem === 'israelConnection' ? { error: t('pay.context.problem.israelConnection', locale) } : {})} testID="context-connection" />
          <Txt variant="caption" tone="secondary" testID="context-count">
            {t('pay.context.connection.count', locale, { count: model.contextCount(), max: CONTEXT_CONNECTION_MAX })}
          </Txt>
        </Card>
      ) : null}
      {s.note ? (
        <Card>
          <Txt variant="caption" tone="secondary">
            {t('pay.amount.note', locale)}
          </Txt>
          <Txt>{s.note}</Txt>
        </Card>
      ) : null}
    </Screen>
  );
}
