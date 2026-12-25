// M16b share a request link (T-1109): ask someone who has not joined yet. The model makes the link and hands it to the platform
// share sheet (the share message carries the amount and the link, never the note); the same screen lists the links made so far and
// cancels an open one. The calls are bound over the SDK in `api.ts` (T-1136). Until the first read answers the screen shows a skeleton, and while the API answers FEATURE_OFF
// one notice and no control, and `useRequestLinksOn` lets the entries to this screen stay hidden.
import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Share } from 'react-native';
import { surfaceOn, useApi } from '../../src/api.ts';
import { Banner, Button, Card, ListRow, Screen, Skeleton, TextField, Txt } from '../../src/components/index.ts';
import { ConsentGateContext, legalBuild } from '../../src/consent.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { PerDiemNotice, usePayModel } from './index.tsx';
import { formatMoney } from './pay.model.ts';
import { createRequestLinkModel, type RequestLinkModel } from './request-link.model.ts';

/** Whether request links are on for this member: undefined while asking, false for FEATURE_OFF or any failure. Entries to the screen show only on true. */
export function useRequestLinksOn(): boolean | undefined {
  const api = useApi();
  const [on, setOn] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void surfaceOn(() => api.requestLinks.list()).then((v) => live && setOn(v));
    return () => void (live = false);
  }, [api]);
  return on;
}

/** T-1933: a kept per-diem outcome and the lock are on every pay screen; they live in the pay model. */
function PayNotice() {
  return <PerDiemNotice model={usePayModel()} />;
}

export default function RequestLinkScreen() {
  const api = useApi();
  const router = useRouter();
  const locale = useLocale();
  // The app's root always provides it; a screen drawn without one has no consent screen to go to.
  const gate = useContext(ConsentGateContext);
  const base = legalBuild().webBaseUrl;
  const model = useMemo(
    () => (base ? createRequestLinkModel({ links: api.requestLinks, share: (message) => Share.share({ message }), router, gate, linkBase: base, locale }) : undefined),
    [api, router, gate, base, locale],
  );
  if (!model) {
    return (
      <Screen title={t('pay.link.title', locale)} testID="screen-pay-request-link">
        <Banner tone="info" body={t('pay.link.unavailable', locale)} testID="request-link-unavailable" />
      </Screen>
    );
  }
  return <RequestLinkView model={model} notice={<PayNotice />} />;
}

export function RequestLinkView({ model, notice }: { model: RequestLinkModel; notice?: ReactNode }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  useEffect(() => () => model.leave(), [model]);
  // Until the first list read answers the screen cannot know whether request links are on: the title and a skeleton, no control (T-1394).
  if (!s.loaded) {
    return (
      <Screen title={t('pay.link.title', locale)} testID="screen-pay-request-link">
        {notice}
        <Skeleton />
      </Screen>
    );
  }
  // The flag is off: one plain notice and no control.
  if (s.off) {
    return (
      <Screen title={t('pay.link.title', locale)} testID="screen-pay-request-link">
        {notice}
        <Banner tone="info" body={t('pay.link.unavailable', locale)} testID="request-link-unavailable" />
      </Screen>
    );
  }
  const open = s.links.filter((l) => l.status === 'open');
  return (
    <Screen writing={s.busy} title={t('pay.link.title', locale)} testID="screen-pay-request-link" footer={<Button label={t('pay.link.create', locale)} onPress={() => void model.create()} loading={s.busy} disabled={!s.amountText.trim()} testID="request-link-create" />}>
      {notice}
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="request-link-error" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice.key, locale, s.notice.vars)} testID="request-link-notice" /> : null}
      <Txt>{t('pay.link.intro', locale)}</Txt>
      <Card testID="request-link-currency">
        {(['ILS', 'USD'] as const).map((c, i) => (
          <ListRow key={c} title={t(c === 'ILS' ? 'currency.ils' : 'currency.usd', locale)} selected={s.currency === c} onPress={() => model.setCurrency(c)} testID={`request-link-currency-${c}`} last={i === 1} />
        ))}
      </Card>
      <TextField label={t('pay.amount.label', locale)} value={s.amountText} onChangeText={model.setAmount} keyboardType="decimal-pad" testID="request-link-amount" />
      <TextField label={t('pay.amount.note', locale)} helper={t('pay.amount.noteHelper', locale)} value={s.note} onChangeText={model.setNote} maxLength={140} testID="request-link-note" />
      {s.link ? <Button label={t('pay.link.shareAgain', locale)} variant="secondary" onPress={() => void model.shareAgain()} testID="request-link-again" /> : null}
      {open.length ? (
        <Card testID="request-link-list">
          <Txt variant="caption" tone="secondary">
            {t('pay.link.open', locale)}
          </Txt>
          {open.map((l, i) => (
            <ListRow key={l.id} title={formatMoney(l.amount, locale)} subtitle={t('pay.link.expires', locale, { date: new Date(l.expiresAt).toLocaleDateString(locale === 'he' ? 'he-IL' : 'en-US') })} trailing={t('common.cancel', locale)} {...(s.busy ? {} : { onPress: () => void model.cancel(l.id) })} testID={`request-link-cancel-${l.id}`} last={i === open.length - 1} />
          ))}
        </Card>
      ) : null}
    </Screen>
  );
}
