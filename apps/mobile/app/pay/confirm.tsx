// M15 confirm: one Idempotency-Key per sheet, kept through the passkey step-up and a retry, so a double
// tap is one transfer. A held first payment shows the hold banner with cancel. When the recipient
// receives another currency, the sheet shows what they receive from the server's preview, and the sent
// sheet shows both amounts from the transfer itself (T-0516). T-0530: the sheet names the recipient as the API
// resolved them ("Avi E.", or "a Zuz member"), never by id. T-1185: the context block is left out when the wizard's `who` step collected it.
// T-1960: a send like an earlier one is asked about here (`RepeatNotice`, which the request inbox shows too).
// T-1186: with the wizard on the old context card never shows (the `who` screen asks all five), the sheet gives a one-line summary of the steps, and a conflict on the key shows a calm notice.
import { useEffect, useState } from 'react';
import { Platform, useWindowDimensions, View } from 'react-native';
import { amountSize } from '../../src/components/AmountEntry.tsx';
import { PersonRow } from '../../src/components/PersonRow.tsx';
import { scaledLineHeight } from '../../src/components/Txt.tsx';
import { Banner, Button, Card, ListRow, Screen, TextField, Txt } from '../../src/components/index.ts';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { t, useLocale, type CopyKey } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { unreadKey } from '../../src/recent-send.ts';
import { useTheme } from '../../src/theme.ts';
import { PerDiemNotice, usePayModel } from './index.tsx';
import { CONTEXT_CATEGORIES, CONTEXT_CONNECTION_MAX, convertedTo, formatMoney, fromPerDiem, oneStop, orgProblemKey, parseAmount, recipientLabel, type PayModel } from './pay.model.ts';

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
  // T-1281: a cancel was refused, so the transfer is not held any more: nothing of the hold is offered or said.
  const holdOver = held && s.holdOver === s.result?.id;
  // A conflict's words speak of a request; on this sheet it is a payment.
  const error = s.error?.key === 'pay.inbox.gone' ? { key: 'pay.send.conflict' as const } : s.error;
  const orgName = s.who.organizations.items.find((o) => o.id === s.who.organizationId)?.name;
  const summary = s.who.enabled && s.who.collected && s.context.category !== undefined && s.who.basis !== undefined ? [s.who.name.trim(), t(`profile.category.${s.context.category}`, locale), t(`pay.basis.${s.who.basis}`, locale), orgName, amount].filter((x): x is string => !!x) : undefined;
  const orgs = s.who.organizations;
  const account = fromPerDiem(s);
  const row = account ? s.perDiems?.find((r) => r.enrolmentId.toLowerCase() === s.source!.toLowerCase()) : undefined;
  const kept = s.lock && s.lock.state !== 'signed_out' ? s.lock.kept : undefined;
  /** This sheet's per-diem send is out: nothing more is sent from it. */
  const over = account && s.diemOver === true;
  const orgBlocked = s.who.enabled && s.who.collected && !done && !held && !over && (orgs.status === 'failed' || (orgs.status === 'ready' && orgs.items.length === 0));
  /** The kept outcome is this sheet's own answer. */
  const own = account && kept !== undefined && kept.outcome === s.diemMine ? kept : undefined;
  // A refused field of the form is filled on this sheet, so Send stays; the wizard's is filled a step back.
  const field = own?.outcome.kind === 'nothing_sent' ? own.outcome.problem?.['field'] : undefined;
  const fixable = typeof field === 'string' && field.startsWith('recipientContext') && !s.who.collected;
  const ended = own !== undefined && !fixable;
  const send = async () => {
    if (fixable && own && !(await model.diemDismiss(own.id))) return;
    await model.send();
  };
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
  const leave = useFlowEnd(s.busy ? { href: FLOW_HOME, blocked: true } : s.result !== undefined || over || ended || nothing ? { href: FLOW_HOME } : {});
  // Done closes the answer shown with it, when this sheet's send made it.
  const close = async () => {
    if (own && !(await model.diemDismiss(own.id))) return;
    leave();
  };
  // The source that cannot pay is said where it would be named, with the ways on. Nothing else is tried.
  const sourceProblem: CopyKey | undefined =
    !account || over || ended || nothing || s.result !== undefined ? undefined : row?.reach === 'no' ? 'pay.perDiem.cannotPay' : row?.reach === 'failed' ? 'pay.perDiem.notChecked' : row ? undefined : s.perDiemList === 'failed' ? 'pay.perDiem.listFailed' : s.perDiemList === 'ready' ? 'pay.perDiem.gone' : undefined;
  const failedRead = s.perDiemList === 'failed' || row?.reach === 'failed';
  const doneButton = <Button label={t('common.done', locale)} onPress={() => void close()} testID="flow-done" />;
  const willReceive = done || holdOver ? undefined : convertedTo(s.preview);
  // Only a settled transfer was received: a cancelled one carries its conversion too.
  const received = s.result?.state === 'settled' ? convertedTo(s.result) : undefined;
  return (
    <Screen
      title={t('pay.confirm.title', locale)}
      {...(nothing ? {} : { subtitle: oneStop(t('pay.confirm.body', locale, { amount, to: recipientLabel(s, locale) })) })}
      testID="screen-pay-confirm"
      footer={
        held ? (
          <>
            {doneButton}
            {holdOver ? null : <Button label={t('pay.hold.cancel', locale)} variant="destructive" onPress={() => void model.cancelHold()} loading={s.busy} testID="confirm-cancel-hold" />}
          </>
        ) : done || over || ended || nothing ? (
          doneButton
        ) : (
          <Button label={t('pay.confirm.send', locale, { amount })} onPress={() => void send()} loading={s.busy} disabled={s.repeat !== undefined || (account && ((kept !== undefined && !fixable) || s.perDiemList !== 'ready' || row?.reach !== 'yes'))} wholeNumbers testID="confirm-send" />
        )
      }
    >
      {nothing ? null : (
        <>
          <PersonRow name={s.recipientName} testID="confirm-person" changeTestID="confirm-change" />
          <HeroAmount text={amount} />
        </>
      )}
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
      {row ? (
        <Txt tone="secondary" testID="confirm-source">
          {t('pay.perDiem.from', locale, { institution: `\u2068${row.institutionName}\u2069` })}
        </Txt>
      ) : null}
      {account && !row && !sourceProblem && !over && !ended && !nothing && s.result === undefined ? (
        <Txt tone="secondary" testID="confirm-source">
          {t('pay.perDiem.asking', locale)}
        </Txt>
      ) : null}
      {summary && !done && !held ? <Labels items={summary} testID="confirm-summary" /> : null}
      <PerDiemNotice model={model} />
      <RepeatNotice model={model} />
      {stopped && awaited ? <Banner tone="info" body={t('pay.perDiem.stillPending', locale)} testID="confirm-still-pending" /> : null}
      {sourceProblem ? (
        <>
          <Banner tone="warning" body={t(sourceProblem, locale)} testID={`confirm-source-${s.perDiemList === 'failed' ? 'failed' : !row ? 'gone' : row.reach === 'failed' ? 'unchecked' : 'unreachable'}`} />
          {failedRead ? <Button label={t('pay.perDiem.retry', locale)} variant="secondary" onPress={() => void model.loadPerDiems()} testID="confirm-source-retry" /> : null}
          <Button label={t('pay.perDiem.chooseSource', locale)} variant="secondary" onPress={model.chooseSource} testID="confirm-source-choose" />
        </>
      ) : null}
      {nothing ? <Banner tone="info" body={t(s.unanswered ? 'pay.amount.unanswered' : s.unchecked ? 'pay.unchecked' : 'pay.confirm.nothing', locale)} testID="confirm-nothing" /> : null}
      {s.needsStepUp ? <Banner tone="info" body={t('pay.confirm.stepUp', locale)} testID="confirm-stepup" /> : null}
      {error ? <Banner tone="danger" body={t(error.key, locale, s.error?.vars)} testID="confirm-error" /> : null}
      {s.error?.key === 'pay.who.refused' ? <Button label={t('pay.who.back', locale)} variant="secondary" onPress={model.backToWho} testID="confirm-back-to-who" /> : null}
      {orgBlocked ? (
        <>
          <Banner tone="warning" body={t(orgProblemKey(s), locale)} testID="confirm-org-unavailable" />
          <Button label={t('pay.org.retry', locale)} variant="secondary" onPress={() => void model.loadOrganizations()} testID="confirm-org-retry" />
        </>
      ) : null}
      {s.notice ? <Banner tone="success" body={t(s.notice.key, locale, s.notice.vars)} testID="confirm-notice" /> : null}
      {held && !holdOver && s.result?.holdReleasesAt ? <Banner tone="warning" body={t('pay.hold.banner', locale, { until: new Date(s.result.holdReleasesAt).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US') })} testID="confirm-hold" /> : null}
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
            <ListRow key={c} title={t(`profile.category.${c}`, locale)} selected={s.context.category === c} onPress={() => model.setContextCategory(c)} accessibilityLabel={t(`profile.category.${c}`, locale)} testID={`context-category-${c}`} last={i === CONTEXT_CATEGORIES.length - 1} />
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

const REPEAT_STATES = ['held', 'pending', 'in_review', 'settled', 'returned', 'failed', 'cancelled'] as const;

/**
 * T-1960: the sends to this person for this amount in the last 24 hours, each with its state and time, and what could not be read.
 * The call is made only by "this is another payment".
 */
export function RepeatNotice({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const ask = s.repeat;
  if (!ask) return null;
  const to = `\u2068${ask.to ?? t('pay.confirm.aMember', locale)}\u2069`;
  return (
    <Card testID="repeat">
      <Txt variant="headline">{t(ask.sends.length ? 'pay.repeat.title' : 'pay.repeat.unchecked', locale)}</Txt>
      {ask.sends.length ? null : <Txt>{t('pay.repeat.about', locale, { amount: `\u2068${formatMoney(ask.amount, locale)}\u2069`, name: to })}</Txt>}
      {ask.sends.map((x) => (
        <Txt key={x.id}>
          {t('pay.repeat.send', locale, {
            amount: `\u2068${formatMoney(x.amount, locale)}\u2069`,
            name: to,
            // An unknown state counts as under way.
            state: t(`pay.repeat.state.${REPEAT_STATES.find((c) => c === x.state) ?? 'pending'}`, locale),
            when: `\u2068${new Date(x.at).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US')}\u2069`,
          })}
        </Txt>
      ))}
      {ask.unread.map((u) => (
        <Txt key={unreadKey(u)} tone="secondary">
          {u.list === 'per_diem' ? t('pay.repeat.unread.per_diem', locale, { institution: `\u2068${u.institutionName}\u2069` }) : u.list === 'purse' ? t(`pay.repeat.unread.purse.${u.currency}`, locale) : t(`pay.repeat.unread.${u.list}`, locale)}
        </Txt>
      ))}
      <Button label={t('pay.perDiem.confirm', locale)} variant="secondary" onPress={() => void model.confirmRepeat()} loading={s.busy} testID="repeat-confirm" />
      <Button label={t('pay.repeat.keep', locale)} variant="tertiary" onPress={model.keepRepeat} disabled={s.busy} testID="repeat-keep" />
    </Card>
  );
}

/** The amount the sheet is about, large, and on one line whatever its length and the text size: a number is never broken. */
function HeroAmount({ text }: { text: string }) {
  const th = useTheme();
  const { width, fontScale } = useWindowDimensions();
  const type = th.typography.moneyHero;
  const size = amountSize(text, type.fontSize, width - 2 * th.layout.gutter.mobile, fontScale);
  return (
    <Txt variant="moneyHero" testID="confirm-amount" style={[{ textAlign: 'center', fontSize: size, lineHeight: scaledLineHeight(Math.ceil((size * type.lineHeight) / type.fontSize), fontScale), letterSpacing: (size * type.letterSpacing) / type.fontSize }, ONE_LINE]}>
      {text}
    </Txt>
  );
}
const ONE_LINE = Platform.OS === 'web' ? ({ whiteSpace: 'nowrap' } as object) : null;

/** What the member said on the steps before, each answer a label of its own; they wrap as a line of them. */
function Labels({ items, testID }: { items: readonly string[]; testID: string }) {
  const th = useTheme();
  const locale = useLocale();
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  return (
    <View testID={testID} style={[{ flexDirection: 'row', flexWrap: 'wrap', gap: th.space[2] }, webDirection]}>
      {items.map((x, i) => (
        <View key={i} style={{ flexShrink: 1, maxWidth: '100%', backgroundColor: th.color.bg.surface, borderRadius: th.radius.md, paddingHorizontal: th.space[3], paddingVertical: th.space[1] }}>
          <Txt variant="caption" tone="secondary">
            {x}
          </Txt>
        </View>
      ))}
    </View>
  );
}
