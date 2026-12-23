// M11 convert: amount and direction, a quote with rate, markup and total counting down 30 seconds,
// convert under the passkey step-up; an expired quote is replaced on its own.
import { useEffect, useMemo } from 'react';
import { uuidv7 } from '@zuz/domain';
import { subjectOf, useApi, type FxListItem } from '../../src/api.ts';
import { useSession } from '../../src/session.ts';
import { useNow } from '../../src/clock.ts';
import { Banner, Button, Card, ListRow, Screen, SectionTitle, Skeleton, TextField, Txt, type IconName, type TileTint } from '../../src/components/index.ts';
import { intlLocale, onward, t, useLocale, type CopyKey, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { unansweredAsks } from '../../src/unanswered-asks.ts';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { available, createFxModel, fmt, markupPercent, other, type FxModel } from './fx.model.ts';

export function useFxModel(): FxModel {
  const api = useApi();
  const locale = useLocale();
  const now = useNow();
  const session = useSession();
  return useMemo(
    () => createFxModel({ fx: api.fx, accounts: () => api.pay.listAccounts(), newKey: uuidv7, now, locale, member: () => subjectOf(session.accessToken()) ?? '' }),
    [api, locale, now, session],
  );
}

const LOOKS: Record<FxListItem['state'], { word: CopyKey; icon: { name: IconName; tint: TileTint } }> = {
  processing: { word: 'fx.list.processing', icon: { name: 'arrow-left-right', tint: 'orange' } },
  converted: { word: 'fx.list.converted', icon: { name: 'check', tint: 'green' } },
  not_converted: { word: 'fx.list.notConverted', icon: { name: 'undo-2', tint: 'pink' } },
};

/** A conversion of the list: its state, when, the amount paid, and only as the server says it, what is set aside. */
function ConversionRow({ item, locale }: { item: FxListItem; locale: Locale }) {
  const look = LOOKS[item.state];
  const when = new Date(item.createdAt).toLocaleString(intlLocale(locale), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  // The amount is its own run inside the sentence, so it keeps its order in Hebrew (as T-1751).
  const total =
    item.total && item.state !== 'not_converted'
      ? t(item.state === 'converted' ? 'fx.list.received' : 'fx.list.toReceive', locale, { total: `\u2068${fmt(item.total, locale)}\u2069` })
      : undefined;
  const details = [when, total, item.setAside ? t('fx.list.setAside', locale) : undefined].filter(Boolean).join(' · ');
  return <ListRow testID={`fx-item-${item.id}`} icon={look.icon} title={t(look.word, locale)} subtitle={details} trailing={fmt(item.from, locale)} />;
}

export default function ConvertScreen() {
  return <ConvertView model={useFxModel()} />;
}

export function ConvertView({ model }: { model: FxModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  useEffect(() => model.attach(), [model]);
  // Another screen's answer changes what this one has to say.
  useStore(unansweredAsks.store);
  useEffect(() => {
    if (!s.quote) return;
    const id = setInterval(() => model.tick(), 1000);
    return () => clearInterval(id);
  }, [model, s.quote]);
  // A result ends the flow (T-1958). The balances are read again behind it, which never takes the way out away.
  // While the conversion is out, back waits for its answer.
  const leave = useFlowEnd(s.converting ? { href: FLOW_HOME, blocked: true } : s.result ? { href: FLOW_HOME } : {});
  if (s.mode === 'loading' && !s.result) {
    return (
      <Screen title={t('fx.title', locale)} testID="screen-convert">
        <Skeleton />
      </Screen>
    );
  }
  const late = s.result ? [] : model.lateWords();
  // While it is still being processed, that is the line to show.
  const open = s.busy || s.result || s.notice?.key === 'fx.processing' ? undefined : model.openLine();
  const footer = s.result ? (
    <>
      <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" />
      <Button label={t('fx.again', locale)} variant="secondary" onPress={model.reset} testID="fx-again" />
    </>
  ) : s.quote ? (
    <Button label={t('fx.confirm', locale)} onPress={() => void model.confirm()} loading={s.busy} testID="fx-confirm" />
  ) : (
    <Button label={t('fx.getQuote', locale)} onPress={() => void model.getQuote()} loading={s.busy} disabled={!s.amountText.trim()} testID="fx-quote" />
  );
  return (
    <Screen title={t('fx.title', locale)} subtitle={t('fx.subtitle', locale)} testID="screen-convert" footer={footer}>
      {s.needsStepUp ? <Banner tone="info" body={t('fx.stepUp', locale)} testID="fx-stepup" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="fx-error" /> : null}
      {s.notice ? <Banner tone={s.result ? 'success' : 'warning'} body={t(s.notice.key, locale, s.notice.vars)} testID="fx-notice" /> : null}
      {late.map((w) => (
        <Banner key={w.id} tone="warning" body={t(w.key, locale, w.vars)} testID="fx-landed" />
      ))}
      {open ? <Banner tone="warning" body={t(open === 'this' ? 'fx.noAnswer' : 'fx.noAnswer.other', locale)} testID="fx-unanswered" /> : null}
      {s.listFailed ? <Banner tone="warning" body={t('fx.list.failed', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.loadConversions() }} testID="fx-list-failed" /> : null}
      {s.conversions === undefined && !s.listFailed ? <Skeleton testID="fx-list-loading" lines={2} /> : null}
      {s.conversions?.length ? (
        <Card testID="fx-list">
          <SectionTitle title={t('fx.list.title', locale)} small />
          {s.conversions.map((item) => (
            <ConversionRow key={item.id} item={item} locale={locale} />
          ))}
        </Card>
      ) : null}
      {s.result ? null : (
        <Card>
          <Txt variant="caption" tone="secondary">
            {t('fx.from', locale)}: {s.from} · {t('pay.home.balance', locale)} {fmt(available(s.accounts, s.from), locale)}
          </Txt>
          <Button label={`${t('fx.swap', locale)} ${onward(locale).arrow} ${other(s.from)}`} variant="tertiary" onPress={model.swap} testID="fx-swap" />
          <TextField label={t('fx.amount.label', locale)} value={s.amountText} onChangeText={model.setAmount} keyboardType="decimal-pad" testID="fx-amount" />
        </Card>
      )}
      {s.quote ? (
        <Card testID="fx-quote-card">
          <Txt variant="title2">{t('fx.total', locale, { total: fmt(s.quote.total, locale) })}</Txt>
          <Txt tone="secondary">{t('fx.rate', locale, { rate: s.quote.rate })}</Txt>
          <Txt tone="secondary">{t('fx.markup', locale, { percent: markupPercent(s.quote.markupBps), markup: fmt(s.quote.markup, locale) })}</Txt>
          <Txt variant="caption" tone="secondary" testID="fx-countdown">
            {t('fx.countdown', locale, { s: s.secondsLeft })}
          </Txt>
        </Card>
      ) : null}
    </Screen>
  );
}
