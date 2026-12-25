// P07 add money, one-time (T-0524): who, how much, which purse, how to pay; the club-rate quote when the
// purse is the other currency; the receipt with both amounts, the rate version and, for ACH, the hold.
import { useContext, useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { uuidv7, type Currency } from '@zuz/domain';
import { subjectOf, useApi, type Load } from '../../src/api.ts';
import { onAppActive } from '../../src/app-active.ts';
import { pendingLoad } from '../../src/pending-load.ts';
import { ConsentGateContext } from '../../src/consent.ts';
import { createRefusals } from '../../src/refusals.ts';
import { useSession } from '../../src/session.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { useNow } from '../../src/clock.ts';
import { Banner, Button, Card, ListRow, Screen, SegmentedControl, Skeleton, TextField, Toggle, Txt } from '../../src/components/index.ts';
import { t, useLocale, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useOpener } from '../../src/linking.ts';
import { markupPercent } from '../convert/fx.model.ts';
import { isolate, oneLine } from '../(tabs)/home.model.ts';
import { createAddMoneyModel, crossCurrency, fmt, institutionNeeded, offeredMethods, parseAmount, type AddMoneyModel } from './add-money.model.ts';

const CURRENCIES: readonly Currency[] = ['USD', 'ILS'];

/** Only a settled load says the money was added, and only settled or held says it was paid; any other state reads as being confirmed. */
const BEING_CONFIRMED = { title: 'fund.receipt.processingTitle', paid: 'fund.receipt.asked', credited: 'fund.receipt.toCredit' } as const;
const receiptWords = (state: Load['state']) =>
  state === 'settled'
    ? ({ title: 'fund.receipt.title', paid: 'fund.receipt.paid', credited: 'fund.receipt.credited' } as const)
    : state === 'on_hold'
      ? ({ title: 'fund.receipt.heldTitle', paid: 'fund.receipt.paid', credited: 'fund.receipt.heldCredit' } as const)
      : BEING_CONFIRMED;

export function useAddMoneyModel(): AddMoneyModel {
  const api = useApi();
  const now = useNow();
  const opener = useOpener();
  const session = useSession();
  const router = useRouter();
  const gate = useContext(ConsentGateContext);
  const locale = useLocale();
  return useMemo(() => createAddMoneyModel({ refusals: createRefusals({ gate, router, locale }), fund: api.fund, perDiem: api.perDiem, fx: api.fx, capabilities: () => api.club.getCapabilities(), opener, newKey: uuidv7, now, pending: pendingLoad, partyId: () => subjectOf(session.accessToken()), onActive: (listener) => onAppActive(listener) }), [api, now, opener, session, router, gate, locale]);
}

export default function AddMoneyScreen() {
  const model = useAddMoneyModel();
  // P05 opens Add money for one member it funds (T-0535): that member is chosen once the list has loaded.
  const member = useParams()['member'];
  useEffect(() => {
    if (!member) return;
    // Once, when the list first loads: the funder may still choose someone else afterwards.
    const stop = model.store.subscribe(() => {
      const s = model.store.get();
      if (s.mode !== 'ready') return;
      stop();
      if (s.memberPartyId !== member && s.members.some((m) => m.partyId === member)) model.setMember(member);
    });
    return stop;
  }, [model, member]);
  return <AddMoneyView model={model} />;
}

const dateText = (iso: string, locale: Locale): string => new Date(iso).toLocaleDateString(locale === 'he' ? 'he-IL' : 'en-US', { weekday: 'short', day: 'numeric', month: 'short' });

/** Two or three choices side by side; more are rows, the chosen one spoken as selected. */
function Choice<T extends string>({ name, options, value, label, onChoose, testID }: { name: string; options: readonly T[]; value: T; label: (o: T) => string; onChoose: (o: T) => void; testID: string }) {
  if (options.length <= 3) return <SegmentedControl plainNames label={name} value={value} onChange={onChoose} options={options.map((o) => ({ value: o, label: label(o), testID: `${testID}-${o}` }))} />;
  return (
    <View>
      {options.map((o) => (
        <ListRow key={o} title={label(o)} selected={o === value} onPress={() => onChoose(o)} testID={`${testID}-${o}`} />
      ))}
    </View>
  );
}

/** T-1781: which institution the payment is for, once the server has asked. A name is the institution's own text: drawn as text, in its own direction. */
function Institutions({ model }: { model: AddMoneyModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const choice = s.institutions;
  if (!choice) return null;
  if (choice.status === 'support') return <Banner tone="warning" body={t(choice.line ?? 'fund.hosted.enrolment.support', locale)} testID="fund-institutions-support" />;
  return (
    <Card testID="fund-institutions">
      <Txt variant="caption" tone="secondary">{t('fund.hosted.enrolment.label', locale)}</Txt>
      {choice.status === 'loading' ? <Skeleton lines={2} /> : null}
      {choice.status === 'failed' ? (
        <>
          <Banner tone="warning" body={t('fund.hosted.enrolment.failed', locale)} testID="fund-institutions-failed" />
          <Button label={t('common.retry', locale)} variant="secondary" onPress={() => void model.retryInstitutions()} testID="fund-institutions-retry" />
        </>
      ) : null}
      {choice.items.map((i) => (
        <ListRow key={i.enrolmentId} title={isolate(oneLine(i.name))} selected={i.enrolmentId === s.enrolmentId} accessibilityState={{ disabled: s.busy }} onPress={() => model.chooseInstitution(i.enrolmentId)} testID={`fund-institution-${i.enrolmentId}`} />
      ))}
    </Card>
  );
}

export function AddMoneyView({ model }: { model: AddMoneyModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  useEffect(() => model.watch(), [model]);
  useEffect(() => void model.load(), [model]);
  const expiring = s.pending?.expiresAt !== undefined && !s.pending.expired;
  useEffect(() => {
    if (!s.quote && !expiring) return;
    const id = setInterval(() => model.tick(), 1000);
    return () => clearInterval(id);
  }, [model, s.quote, expiring]);
  // A receipt ends the flow (T-1958): the way out leaves nothing of it behind. While a payment is pending, back stays ordinary.
  const done = !s.pending && s.receipt !== undefined;
  const leave = useFlowEnd(done ? { href: FLOW_HOME } : {});

  if (s.mode === 'loading') {
    return (
      <Screen title={t('fund.title', locale)} testID="screen-add-money">
        <Skeleton />
      </Screen>
    );
  }

  if (s.mode === 'error') {
    return (
      <Screen title={t('fund.title', locale)} testID="screen-add-money" footer={<Button label={t('common.retry', locale)} onPress={() => void model.load()} testID="fund-retry" />}>
        <Banner tone="danger" body={t(s.error?.key ?? 'common.error.generic', locale, s.error?.vars)} testID="fund-error" />
      </Screen>
    );
  }
  if (s.off && !s.held && !s.receipt) {
    return (
      <Screen title={t('fund.title', locale)} testID="screen-add-money">
        {/* How a kept payment ended is still said; the off line is not said twice. */}
        {s.error && s.error.key !== 'fund.off' ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="fund-error" /> : null}
        <Banner tone="info" body={t('fund.off', locale)} testID="fund-off" />
      </Screen>
    );
  }

  const parsed = parseAmount(s.amountText, s.currency);
  const amount = 'amount' in parsed ? fmt(parsed.amount, locale) : '';
  // Confirm is greyed out without an amount, so the field says why.
  const amountProblem = s.amountText.trim() && 'problem' in parsed ? parsed.problem : undefined;
  const needsQuote = crossCurrency(s) && !s.quote;
  const offered = offeredMethods(s);
  const footer = s.pending ? (
    <Button label={t('fund.hosted.check', locale)} onPress={() => void model.checkPending()} loading={s.busy} testID="fund-hosted-check" />
  ) : done ? (
    <>
      <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" />
      <Button label={t('fund.again', locale)} variant="secondary" onPress={model.startOver} testID="fund-again" />
    </>
  ) : s.held ? (
    <Button label={t('fund.hosted.check', locale)} onPress={() => void model.checkPending()} loading={s.busy} testID="fund-hosted-check" />
  ) : !s.method ? undefined : needsQuote ? (
    <Button label={t('fund.quote.get', locale)} onPress={() => void model.requote()} loading={s.busy} disabled={!s.amountText.trim()} testID="fund-quote" />
  ) : (
    <Button label={t('fund.confirm', locale, { amount })} onPress={() => void model.confirm()} loading={s.busy} disabled={!amount || !s.memberPartyId || (s.method === 'hosted' && !s.consent) || institutionNeeded(s)} wholeNumbers testID="fund-confirm" />
  );

  return (
    <Screen writing={s.sending === true} title={t('fund.title', locale)} {...(s.method ? { subtitle: t('fund.subtitle', locale) } : {})} testID="screen-add-money" footer={footer}>
      {s.needsStepUp ? <Banner tone="info" body={t('fund.stepUp', locale)} testID="fund-stepup" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="fund-error" /> : null}
      {s.notice ? <Banner tone="warning" body={t(s.notice.key, locale, s.notice.vars)} testID="fund-notice" /> : null}

      {s.held && !s.receipt && (s.held.restored || s.held.unknown || !s.pending) ? <Banner tone="info" body={t('fund.continuing', locale, { amount: fmt(s.held.amount, locale) })} wholeNumbers testID="fund-continuing" /> : null}

      {s.pending?.expired ? (
        <Card testID="fund-hosted-pending">
          <Txt variant="title2">{t('fund.hosted.expired.title', locale)}</Txt>
          <Txt>{t('fund.hosted.expired.body', locale)}</Txt>
        </Card>
      ) : s.pending ? (
        <Card testID="fund-hosted-pending">
          <Txt variant="title2">{t('fund.hosted.pending.title', locale)}</Txt>
          <Txt>{t('fund.hosted.pending.body', locale)}</Txt>
          <Button label={t('fund.hosted.reopen', locale)} variant="secondary" onPress={() => void model.reopen()} testID="fund-hosted-reopen" />
        </Card>
      ) : s.receipt ? (
        <Card testID="fund-receipt">
          <Txt variant="title2">{t(receiptWords(s.receipt.state).title, locale)}</Txt>
          <Txt testID="fund-receipt-paid">{t(receiptWords(s.receipt.state).paid, locale, { paid: fmt(s.receipt.paid, locale) })}</Txt>
          <Txt testID="fund-receipt-credited">{t(receiptWords(s.receipt.state).credited, locale, { credited: fmt(s.receipt.credited, locale) })}</Txt>
          {s.receipt.rateVersion !== undefined ? <Txt tone="secondary">{t('fund.receipt.rate', locale, { version: s.receipt.rateVersion })}</Txt> : null}
          {s.receipt.state === 'on_hold' && s.receipt.holdUntil ? <Banner tone="warning" body={t('fund.receipt.held', locale, { date: dateText(s.receipt.holdUntil, locale) })} testID="fund-receipt-hold" /> : null}
          {receiptWords(s.receipt.state) === BEING_CONFIRMED ? <Banner tone="info" body={t('fund.receipt.processing', locale)} testID="fund-receipt-processing" /> : null}
        </Card>
      ) : s.held ? null : (
        <>
          {s.members.length > 1 ? (
            <Card>
              <Txt variant="caption" tone="secondary">{t('fund.member.label', locale)}</Txt>
              <View>
                {s.members.map((m) => (
                  <ListRow key={m.partyId} title={m.self ? t('fund.member.self', locale) : (m.name ?? m.partyId)} selected={m.partyId === s.memberPartyId} onPress={() => model.setMember(m.partyId)} testID={`fund-member-${m.partyId}`} />
                ))}
              </View>
            </Card>
          ) : s.members.length === 0 ? (
            <Banner tone="info" body={t('fund.member.none', locale)} testID="fund-no-member" />
          ) : null}
          {!s.method ? (
            s.members.length > 0 ? <Banner tone="info" body={t('fund.unavailable', locale)} testID="fund-unavailable" /> : null
          ) : (
            <>
              <Card>
                <TextField label={t('fund.amount.label', locale)} value={s.amountText} onChangeText={model.setAmount} keyboardType="decimal-pad" testID="fund-amount" {...(amountProblem ? { error: t(amountProblem, locale) } : {})} />
                <Txt variant="caption" tone="secondary">{t('fund.currency.label', locale)}</Txt>
                <Choice name={t('fund.currency.label', locale)} options={CURRENCIES} value={s.currency} label={(c) => c} onChoose={(c) => void model.setCurrency(c)} testID="fund-currency" />
                <Txt variant="caption" tone="secondary">{t('fund.purse.label', locale)}</Txt>
                <Choice name={t('fund.purse.label', locale)} options={CURRENCIES} value={s.purse} label={(c) => t(`fund.purse.${c}`, locale)} onChoose={(c) => void model.setPurse(c)} testID="fund-purse" />
              </Card>
              {s.quote ? (
                <Card testID="fund-quote-card">
                  <Txt variant="title2">{t('fund.quote.lands', locale, { credited: fmt({ minor: BigInt(s.quote.total.minor), currency: s.quote.total.currency }, locale) })}</Txt>
                  <Txt tone="secondary">{t('fund.quote.rate', locale, { rate: s.quote.rate, version: s.quote.rateVersion ?? '—' })}</Txt>
                  <Txt tone="secondary">{t('fx.markup', locale, { percent: markupPercent(s.quote.markupBps), markup: fmt({ minor: BigInt(s.quote.markup.minor), currency: s.quote.markup.currency }, locale) })}</Txt>
                  <Txt variant="caption" tone="secondary" testID="fund-countdown">{t('fund.quote.countdown', locale, { s: s.secondsLeft })}</Txt>
                </Card>
              ) : null}
              {s.method === 'hosted' ? <Institutions model={model} /> : null}
              <Card>
                <Txt variant="caption" tone="secondary">{t('fund.method.label', locale)}</Txt>
                {offered.length === 1 ? (
                  <Txt testID="fund-method-only">{t(`fund.method.${s.method}`, locale)}</Txt>
                ) : (
                  <Choice name={t('fund.method.label', locale)} options={offered} value={s.method} label={(m) => t(`fund.method.${m}`, locale)} onChoose={model.setMethod} testID="fund-method" />
                )}
                {s.method === 'ach' ? <Banner tone="warning" body={t('fund.ach.notice', locale)} testID="fund-ach-notice" /> : null}
                {s.method === 'hosted' ? (
                  <>
                    <Banner tone="info" body={t('fund.hosted.notice', locale)} testID="fund-hosted-notice" />
                    <Toggle label={t('fund.hosted.consent', locale)} hint={t('fund.hosted.consent.hint', locale)} value={s.consent} onChange={model.setConsent} testID="fund-hosted-consent" />
                  </>
                ) : null}
              </Card>
            </>
          )}
          <Button label={t('fund.autoReload.link', locale)} variant="tertiary" onPress={() => router.push('/fund/auto-reload')} testID="fund-auto-reload" />
        </>
      )}
    </Screen>
  );
}
