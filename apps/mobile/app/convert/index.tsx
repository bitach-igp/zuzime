// M11 convert: amount and direction, a quote with rate, markup and total counting down 30 seconds,
// convert under the passkey step-up; an expired quote is replaced on its own. With the flag off there is
// a line saying so in place of the form; balances that could not be read can be read again (T-1279).
import { useContext, useEffect, useMemo } from 'react';
import { Platform, Pressable, View } from 'react-native';
import { uuidv7 } from '@zuz/domain';
import { subjectOf, useApi, type FxListItem } from '../../src/api.ts';
import { useSession } from '../../src/session.ts';
import { useNow } from '../../src/clock.ts';
import { Banner, Button, Card, Icon, ListRow, Screen, SectionTitle, Skeleton, TextField, Txt, type IconName, type TileTint } from '../../src/components/index.ts';
import { intlLocale, isRtl, onward, t, useLocale, type CopyKey, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { ConsentGateContext } from '../../src/consent.ts';
import { RouterContext } from '../../src/navigation.ts';
import { createRefusals } from '../../src/refusals.ts';
import { useTheme } from '../../src/theme.ts';
import { unansweredAsks } from '../../src/unanswered-asks.ts';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { available, createFxModel, fmt, markupPercent, other, type FxModel } from './fx.model.ts';

export function useFxModel(): FxModel {
  const api = useApi();
  const locale = useLocale();
  const now = useNow();
  const session = useSession();
  // The app's root always provides both; a screen drawn without a router has no consent screen to go to.
  const router = useContext(RouterContext);
  const gate = useContext(ConsentGateContext);
  return useMemo(
    () => createFxModel({ ...(router ? { refusals: createRefusals({ gate, router, locale }) } : {}), fx: api.fx, accounts: () => api.pay.listAccounts(), capabilities: async () => api.club.getCapabilities(), newKey: uuidv7, now, locale, member: () => subjectOf(session.accessToken()) ?? '' }),
    [api, locale, now, session, router, gate],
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

/** The other way round: the two currencies with the arrow icon between them. Spoken with where the money would go. */
function SwapButton({ to, onPress, locale }: { to: string; onPress: () => void; locale: Locale }) {
  const th = useTheme();
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: isRtl(locale) ? ('rtl' as const) : ('ltr' as const) } : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${t('fx.swap', locale)} ${onward(locale).arrow} ${to}`}
      onPress={onPress}
      testID="fx-swap"
      style={({ pressed }) => ({ minHeight: th.size.touch, paddingHorizontal: th.space[4], paddingVertical: th.space[2], borderRadius: th.radius.button, backgroundColor: th.color.action.primarySubtle, justifyContent: 'center', alignSelf: 'center', maxWidth: '100%', opacity: pressed ? 0.7 : 1 })}
    >
      <View style={[{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: th.space[2] }, webDirection]}>
        <Txt variant="button" tone="onSubtle">
          {t('fx.swap', locale)}
        </Txt>
        <Icon name="arrow-left-right" size={th.icon.size.md} color={th.color.action.onSubtle} />
        <Txt variant="button" tone="onSubtle">
          {to}
        </Txt>
      </View>
    </Pressable>
  );
}

/** A group of conversions under its title. */
function ConversionList({ items, title, locale, testID }: { items: readonly FxListItem[]; title: CopyKey; locale: Locale; testID: string }) {
  if (!items.length) return null;
  return (
    <Card testID={testID}>
      <SectionTitle title={t(title, locale)} small />
      {items.map((item) => (
        <ConversionRow key={item.id} item={item} locale={locale} />
      ))}
    </Card>
  );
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
  // The unfinished ones stand above the form; the finished ones, which can be many, below it.
  // One whose amount is still set aside is not finished, whatever its state.
  const stillOpen = (c: FxListItem) => c.state === 'processing' || c.setAside;
  const unfinished = s.conversions?.filter(stillOpen) ?? [];
  const finished = s.conversions?.filter((c) => !stillOpen(c)) ?? [];
  const late = s.result ? [] : model.lateWords();
  const closed = model.closed();
  // While it is still being processed, that is the line to show.
  const open = s.busy || s.result || s.notice?.key === 'fx.processing' ? undefined : model.openLine();
  const footer = s.result ? (
    <>
      <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" />
      <Button label={t('fx.again', locale)} variant="secondary" onPress={model.reset} testID="fx-again" />
    </>
  ) : closed ? undefined : s.quote ? (
    <Button label={t('fx.confirm', locale)} onPress={() => void model.confirm()} loading={s.busy} testID="fx-confirm" />
  ) : (
    <Button label={t('fx.getQuote', locale)} onPress={() => void model.getQuote()} loading={s.busy} disabled={!s.amountText.trim()} testID="fx-quote" />
  );
  return (
    <Screen title={t('fx.title', locale)} {...(s.off ? {} : { subtitle: t('fx.subtitle', locale) })} testID="screen-convert" {...(footer ? { footer } : {})}>
      {s.off ? <Banner tone="info" body={t('fx.off', locale)} testID="fx-off" /> : null}
      {s.mode === 'error' && !s.result && !closed ? <Banner tone="danger" body={t('fx.balance.failed', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} testID="fx-balance-failed" /> : null}
      {s.needsStepUp ? <Banner tone="info" body={t('fx.stepUp', locale)} testID="fx-stepup" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="fx-error" /> : null}
      {s.notice ? <Banner tone={s.result ? 'success' : 'warning'} body={t(s.notice.key, locale, s.notice.vars)} wholeNumbers testID="fx-notice" /> : null}
      {late.map((w) => (
        <Banner key={w.id} tone="warning" body={t(w.key, locale, w.vars)} testID="fx-landed" />
      ))}
      {open ? <Banner tone="warning" body={t(open === 'this' ? 'fx.noAnswer' : 'fx.noAnswer.other', locale)} testID="fx-unanswered" /> : null}
      {s.listFailed ? <Banner tone="warning" body={t('fx.list.failed', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.loadConversions() }} testID="fx-list-failed" /> : null}
      {s.conversions === undefined && !s.listFailed ? <Skeleton testID="fx-list-loading" lines={2} /> : null}
      <ConversionList items={unfinished} title="fx.list.title" locale={locale} testID="fx-list" />
      {s.result || closed ? null : (
        <Card>
          <Txt variant="caption" tone="secondary">
            {t('fx.from', locale)}: {s.from}
            {s.mode === 'ready' ? ` · ${t('pay.home.balance', locale)} ${fmt(available(s.accounts, s.from), locale)}` : ''}
          </Txt>
          <SwapButton to={other(s.from)} onPress={model.swap} locale={locale} />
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
      <ConversionList items={finished} title={unfinished.length ? 'fx.list.earlier' : 'fx.list.title'} locale={locale} testID="fx-list-done" />
    </Screen>
  );
}
