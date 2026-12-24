// M10 transaction detail: kind, state, amount, when, the counterparty, a declined purchase's reason
// in plain words, and whatever the merchant sent, shown as the text it is. T-1749: a payment to a member that is on hold shows until when
// and can be cancelled here after one question; a payment between members says so, and its note is the sender's own words.
// T-1773: a card purchase shows its category and its country, each only when it is one the app knows how to say.
// T-1951: the row's icon and signed amount at the top, its words for what this build does not know, its 24-hour time, and every
// word a merchant or a member wrote in its own run.
// A transaction that could not be read has Try again; with the wallet off it says activity is not available (T-1278).
import { useEffect, useMemo, useState } from 'react';
import { useWindowDimensions, View } from 'react-native';
import { uuidv7 } from '@zuz/domain';
import { useApi, type Transaction } from '../../src/api.ts';
import { useNow } from '../../src/clock.ts';
import { Words } from '../../src/components/ListRow.tsx';
import { Badge, Banner, Button, Card, IconTile, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { COPY, intlLocale, t, useLocale, type CopyKey, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { useSession } from '../../src/session.ts';
import { useTheme } from '../../src/theme.ts';
import { unansweredAsks } from '../../src/unanswered-asks.ts';
import { amountText, rowIcon, timeText } from '../(tabs)/activity.model.ts';
import { useHomeModel } from '../(tabs)/home.tsx';
import { declinedCopy, isolate, kindWords, memberName, memberWords, oneLine, stateWords, type HomeModel } from '../(tabs)/home.model.ts';
import { partyIdOf } from '../pay/pay.model.ts';
import { createHoldModel, onHold, type HoldModel } from './transaction.model.ts';

/** The category in the app's words; undefined for a word this build does not have. */
function categoryName(category: Transaction['category'], locale: Locale): string | undefined {
  const key = `member.category.${category}`;
  return Object.hasOwn(COPY[locale], key) ? t(key as CopyKey, locale) : undefined;
}

/** A country by name in the app's language, or its code where there is no name for it; undefined when it is no country code. */
function countryName(code: string | undefined, locale: Locale): string | undefined {
  if (!code || !/^[A-Z]{2}$/.test(code)) return undefined;
  // Not every phone's engine has DisplayNames, so the two countries most purchases are made in have the app's own words.
  const own = `tx.country.${code}`;
  if (Object.hasOwn(COPY[locale], own)) return t(own as CopyKey, locale);
  // ZZ is the platform's word for "unknown".
  const Names = Intl.DisplayNames as typeof Intl.DisplayNames | undefined;
  return (Names && code !== 'ZZ' ? new Names([intlLocale(locale)], { type: 'region', fallback: 'none' }).of(code) : undefined) ?? code;
}

export default function TransactionScreen() {
  const params = useParams();
  const api = useApi();
  const now = useNow();
  const model = useHomeModel();
  const me = partyIdOf(useSession().accessToken()) ?? '';
  const id = params['id'] ?? '';
  const hold = useMemo(() => createHoldModel({ pay: api.pay, home: model, id, me, asks: unansweredAsks, newKey: uuidv7, now }), [api, model, id, me, now]);
  return <TransactionView model={model} hold={hold} id={id} accountId={params['account']} />;
}

export function TransactionView({ model, hold, id, accountId }: { model: HomeModel; hold: HoldModel; id: string; accountId: string | undefined }) {
  const s = useStore(model.store);
  const h = useStore(hold.store);
  const locale = useLocale();
  const router = useRouter();
  const th = useTheme();
  const { width } = useWindowDimensions();
  const [searched, setSearched] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    setSearched(false);
    // T-1947: the row's own purse, chosen before anything is read: a conversion has a row of this id in each.
    if (accountId) model.store.patch({ selectedAccountId: accountId });
    void (async () => {
      await model.load();
      if (accountId) await model.selectAccount(accountId);
      // The row may sit on a page the list screen fetched and this screen has not: page until it turns up.
      await model.locate(id, accountId);
      setSearched(true);
    })();
  }, [model, accountId, id, tries]);
  const tx = model.transaction(id);
  const waiting = tx !== undefined && onHold(tx) && !h.passed;
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => void hold.due(), 1000);
    return () => clearInterval(timer);
  }, [hold, waiting]);
  if (s.mode === 'loading' || (!tx && (s.busy || !searched))) {
    return (
      <Screen title={t('tx.title', locale)} testID="screen-tx">
        <Skeleton />
      </Screen>
    );
  }
  if (!tx) {
    const off = s.service?.capabilities.wallet === 'off';
    const footer = (
      <>
        {off ? null : <Button label={t('common.retry', locale)} onPress={() => setTries((n) => n + 1)} testID="tx-retry" />}
        <Button label={t('common.back', locale)} variant="secondary" onPress={router.back} />
      </>
    );
    return (
      <Screen title={t('tx.title', locale)} testID="screen-tx-missing" footer={footer}>
        <Banner tone="warning" body={t(off ? 'home.unavailable' : 'common.error.generic', locale)} />
      </Screen>
    );
  }
  const declined = declinedCopy(tx);
  const p2p = tx.kind === 'p2p';
  const counterparty = memberName(tx);
  const category = tx.kind === 'card' ? categoryName(tx.category, locale) : undefined;
  const country = tx.kind === 'card' ? countryName(tx.country, locale) : undefined;
  const { note, ...others } = tx.untrusted ?? {};
  const details = p2p ? others : (tx.untrusted ?? {});
  const until = hold.offered(tx) ? tx.holdReleasesAt : undefined;
  // The row still reads on hold after a word about it, or could not be loaded: its state is not the payment's any more.
  const outdated = h.stale || (h.word !== undefined && onHold(tx));
  const at = new Date(tx.at);
  const when = Number.isNaN(at.getTime()) ? '' : `${at.toLocaleDateString(intlLocale(locale), { day: 'numeric', month: 'long', year: 'numeric' })}, ${timeText(tx.at)}`;
  const icon = rowIcon(tx);
  const amount = amountText(tx, locale);
  return (
    <Screen writing={h.busy && h.confirming !== undefined} title={p2p ? memberWords(tx, locale) : kindWords(tx, locale)} testID="screen-tx" footer={<Button label={t('tx.help', locale)} variant="tertiary" onPress={() => router.push('/help')} testID="tx-help" />}>
      <View testID="tx-summary" style={{ alignItems: 'center', gap: th.space[3] }}>
        <IconTile name={icon.name} tint={icon.tint} />
        {amount ? <Words text={amount} room={width - 2 * th.layout.gutter.mobile} whole variant="title1" tabular testID="tx-amount" style={{ alignSelf: 'stretch', textAlign: 'center' }} /> : null}
        {/* The badge keeps to its own width, so it is centred by what holds it. */}
        {outdated ? null : (
          <View>
            <Badge label={stateWords(tx, locale)} />
          </View>
        )}
      </View>
      {declined ? <Banner tone="warning" title={t('tx.declined.title', locale)} body={t(declined.key, locale, declined.vars['code'] === undefined ? declined.vars : { code: `\u2066${oneLine(declined.vars['code'])}\u2069` })} testID="tx-declined" /> : null}
      {h.word ? <Banner tone={h.word === 'cancelled' ? 'success' : 'info'} body={t(h.word === 'cancelled' ? 'pay.hold.cancelled' : 'tx.hold.gone', locale)} testID="tx-word" /> : null}
      {h.stale ? <Banner tone="warning" body={t('tx.hold.stale', locale)} action={{ label: t('common.retry', locale), onPress: () => void hold.reload() }} testID="tx-stale" /> : null}
      {h.failed ? <Banner tone="danger" body={t('tx.hold.failed', locale)} testID="tx-cancel-failed" /> : null}
      {until ? (
        <>
          <Banner tone="warning" body={t('pay.hold.banner', locale, { until: new Date(until).toLocaleString(intlLocale(locale)) })} testID="tx-hold" />
          {h.confirming ? (
            <>
              <Banner tone="warning" body={t('tx.hold.confirm', locale)} testID="tx-cancel-confirm" />
              <Button label={t('pay.inbox.cancel.yes', locale)} variant="destructive" onPress={() => void hold.confirm()} loading={h.busy} testID="tx-cancel-yes" />
              <Button label={t('pay.inbox.cancel.keep', locale)} variant="tertiary" onPress={() => void hold.keep()} disabled={h.busy} testID="tx-cancel-keep" />
            </>
          ) : (
            <Button label={t('pay.hold.cancel', locale)} variant="destructive" onPress={hold.open} loading={h.busy} testID="tx-cancel" />
          )}
        </>
      ) : null}
      {when || counterparty || category || country ? (
        <Card>
          {when ? (
            <View style={{ gap: th.space[1] }}>
              <Txt variant="caption" tone="secondary">
                {t('tx.when', locale)}
              </Txt>
              <Txt>{when}</Txt>
            </View>
          ) : null}
          {counterparty ? (
            <View style={{ gap: th.space[1] }}>
              <Txt variant="caption" tone="secondary">
                {t('tx.counterparty', locale)}
              </Txt>
              <Txt testID="tx-counterparty">{counterparty}</Txt>
            </View>
          ) : null}
          {category ? (
            <View style={{ gap: th.space[1] }}>
              <Txt variant="caption" tone="secondary">
                {t('tx.category', locale)}
              </Txt>
              <Txt testID="tx-category">{category}</Txt>
            </View>
          ) : null}
          {country ? (
            <View style={{ gap: th.space[1] }}>
              <Txt variant="caption" tone="secondary">
                {t('tx.country', locale)}
              </Txt>
              <Txt testID="tx-country">{country}</Txt>
            </View>
          ) : null}
        </Card>
      ) : null}
      {p2p && note ? (
        <Card testID="tx-note">
          <Txt variant="caption" tone="secondary">
            {t('tx.note', locale)}
          </Txt>
          <Txt>{isolate(note)}</Txt>
        </Card>
      ) : null}
      {Object.keys(details).length ? (
        <Card testID="tx-untrusted">
          <Txt variant="caption" tone="secondary">
            {t('tx.details', locale)}
          </Txt>
          {Object.entries(details).map(([k, v]) => (
            <Txt key={k} tone="secondary">
              {`\u2066${k}: ${isolate(oneLine(v))}\u2069`}
            </Txt>
          ))}
        </Card>
      ) : null}
    </Screen>
  );
}
