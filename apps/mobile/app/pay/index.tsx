// M12 pay home: the available balance, send, request, split, scan and my code, how many requests
// wait for the member, and the invites they sent (T-1757, while there are any). Each pay screen builds
// its own model; the flow travels in route params.
// T-1921: the scan button follows the device and its flag; "access is off" offers the phone's settings.
import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { uuidv7 } from '@zuz/domain';
import { surfaceOn, useApi } from '../../src/api.ts';
import { useNow } from '../../src/clock.ts';
import { ConsentGateContext } from '../../src/consent.ts';
import { Banner, Button, Card, ListRow, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { useDevice } from '../../src/device.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useOpener } from '../../src/linking.ts';
import { useStore } from '../../src/model.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { usePerDiemSends } from '../../src/per-diem-send.ts';
import { useSession } from '../../src/session.ts';
import { spentFlows } from '../../src/spent-flows.ts';
import { hasInvites } from './invites.model.ts';
import { amountOf, available, createPayModel, diemLines, formatMoney, fromPerDiem, inboxView, onItsWay, oneStop, partyIdOf, seedFromAddress, type PayModel, type Problem } from './pay.model.ts';

/** How long a passkey sheet may be out before the screen says what else can be done. */
export const PASSKEY_WAIT_MS = 8000;

/** One model per screen, seeded from the URL (`to`, `amount`, `currency`, `note`, and the pass's id `flow`, T-1957). */
export function usePayModel(): PayModel {
  // Without the service this throws: a screen is never drawn with the lock silently off.
  const sends = usePerDiemSends();
  const api = useApi();
  const router = useRouter();
  // The app's root always provides it; a screen drawn without one has no consent screen to go to.
  const gate = useContext(ConsentGateContext);
  const device = useDevice();
  const session = useSession();
  const locale = useLocale();
  const now = useNow();
  const params = useParams();
  return useMemo(
    () =>
      createPayModel(
        { pay: api.pay, router, gate, newKey: uuidv7, now, me: partyIdOf(session.accessToken()) ?? '', member: () => partyIdOf(session.accessToken()) ?? '', camera: device.camera, contacts: device.contacts, capabilities: () => api.club.getCapabilities(), inviteRecipient: ({ phone }) => api.recipientInvites.create({ phone }), inviteAvailable: () => surfaceOn(() => api.recipientInvites.list()), spent: spentFlows, locale, perDiem: { api: api.perDiem, sends }, recent: api },
        seedFromAddress(params),
      ),
    [api, router, gate, device, session, locale, now, sends, params],
  );
}

/** The keys that say an access is off: the member can turn it on in the phone's settings for Zuz. */
const ACCESS_OFF: readonly Problem['key'][] = ['pay.recipient.cameraDenied', 'pay.recipient.contactsDenied'];

export function PayErrorBanner({ error, testID }: { error: Problem; testID: string }) {
  const locale = useLocale();
  if (ACCESS_OFF.includes(error.key)) return <AccessOffBanner body={t(error.key, locale, error.vars)} testID={testID} />;
  return <Banner tone="danger" body={t(error.key, locale, error.vars)} testID={testID} />;
}

// Its own component: only this state needs the opener.
function AccessOffBanner({ body, testID }: { body: string; testID: string }) {
  const locale = useLocale();
  const opener = useOpener();
  return <Banner tone="danger" body={body} action={{ label: t('pay.recipient.openSettings', locale), onPress: () => void opener.openSettings().catch(() => undefined) }} testID={testID} />;
}

/**
 * T-1933: what the per-diem service holds, on every pay screen: an outcome nobody has dismissed, the lock and its ways out, and after a
 * press what else it led to. "Got it" closes an older outcome; the sheet that sent closes its own with "Done".
 */
export function PerDiemNotice({ model }: { model: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => model.diemOpen(), [model]);
  const lock = s.lock && s.lock.state !== 'signed_out' ? s.lock : undefined;
  const waiting = lock?.state === 'busy';
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!waiting) return;
    const timer = setTimeout(() => setSlow(true), PASSKEY_WAIT_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  // A purse send or a paid request holds the same lock. After the same wait, what to do; the call itself is left alone.
  const [long, setLong] = useState(false);
  useEffect(() => {
    setLong(false);
    if (!s.paying) return;
    const timer = setTimeout(() => setLong(true), PASSKEY_WAIT_MS);
    return () => clearTimeout(timer);
  }, [s.paying]);
  if (!lock) return null;
  const kept = lock.kept;
  const send = kept?.outcome.kind === 'sent' ? (s.diemNow?.[kept.outcome.send.id] ?? kept.outcome.send) : undefined;
  // A record that cannot be used holds up only a per-diem: it is said where one can be chosen.
  const offered = fromPerDiem(s) || !!s.perDiems?.length;
  const own = kept !== undefined && kept.outcome === s.diemMine;
  // An outcome that is not this screen's own send says so first, with what is known of it.
  const lines = ((): Problem[] => {
    if (!kept) return [];
    const said = diemLines(kept.outcome, send, locale, model.diemDoubts(kept.outcome));
    if (own) return said;
    const money = send?.amount ?? amountOf(kept.outcome);
    if (!money) return s.diemOut ? said : [{ key: 'pay.perDiem.earlierUnknown' }, ...said];
    const amount = `\u2068${formatMoney(money, locale)}\u2069`;
    const name = send?.recipientName ? `\u2068${send.recipientName}\u2069` : undefined;
    // A settled one is one sentence. With this sheet's own send still unknown, none can be called earlier.
    if (send?.state === 'settled') {
      const key = s.diemOut ? (name ? 'pay.perDiem.aPaymentSent' : 'pay.perDiem.aPaymentSentNoName') : name ? 'pay.perDiem.earlierSent' : 'pay.perDiem.earlierSentNoName';
      return [{ key, vars: { amount, ...(name ? { name } : {}) } }, ...said.slice(1)];
    }
    if (s.diemOut) return [{ key: 'pay.perDiem.aPayment', vars: { amount } }, ...said];
    return [name ? { key: 'pay.perDiem.earlierTo', vars: { amount, name } } : { key: 'pay.perDiem.earlier', vars: { amount } }, ...said];
  })();
  return (
    <>
      {kept ? (
        <>
          <Banner tone={send?.state === 'settled' ? 'success' : 'warning'} body={oneStop(lines.map((l) => t(l.key, locale, l.vars)).join(' '))} testID="diem-kept" />
          {send?.state === 'held' ? <Button label={t('pay.perDiem.cancel', locale)} variant="destructive" onPress={() => void model.diemCancel(send.id)} loading={s.busy} testID="diem-cancel" /> : null}
          {own ? null : <Button label={t('pay.perDiem.dismiss', locale)} variant="secondary" onPress={() => void model.diemDismiss(kept.id)} testID="diem-dismiss" />}
        </>
      ) : null}
      {lock.state === 'locked' ? (
        <>
          <Banner tone="warning" body={t('pay.perDiem.locked', locale)} testID="diem-locked" />
          {lock.retry ? <Button label={t('pay.perDiem.retry', locale)} variant="secondary" onPress={() => void model.diemRetry()} loading={s.busy} testID="diem-retry" /> : null}
          <Button label={t('pay.perDiem.check', locale)} variant="secondary" onPress={() => void model.diemCheck()} loading={s.busy} testID="diem-check" />
        </>
      ) : null}
      {lock.state === 'unreadable' && offered ? (
        <>
          <Banner tone="warning" body={t('pay.perDiem.unreadable', locale)} testID="diem-unreadable" />
          {lock.clearable ? <Button label={t('pay.perDiem.clear', locale)} variant="secondary" onPress={() => void model.diemClear()} loading={s.busy} testID="diem-clear" /> : null}
        </>
      ) : null}
      {lock.state === 'unwritable' && offered ? <Banner tone="warning" body={t('pay.perDiem.unwritable', locale)} testID="diem-unwritable" /> : null}
      {waiting && slow ? <Banner tone="info" body={t('pay.perDiem.stillAsking', locale)} testID="diem-still-asking" /> : null}
      {s.paying && long ? <Banner tone="info" body={t('pay.perDiem.stillPaying', locale)} testID="pay-still-paying" /> : null}
      {s.diemSaid ? <Banner tone="warning" body={t(s.diemSaid.key, locale, s.diemSaid.vars)} testID="diem-said" /> : null}
      {s.diemOthers ? (
        <Card testID="diem-others">
          <Txt>{t('pay.perDiem.others', locale)}</Txt>
          {s.diemOthers.map((o) => (
            <Txt key={o.id} variant="headline">
              {o.recipientName ? t('pay.perDiem.other', locale, { amount: `\u2068${formatMoney(o.amount, locale)}\u2069`, name: `\u2068${o.recipientName}\u2069` }) : formatMoney(o.amount, locale)}
            </Txt>
          ))}
          <Button label={t('pay.perDiem.confirm', locale)} variant="secondary" onPress={() => void model.diemConfirm()} loading={s.busy} testID="diem-confirm" />
        </Card>
      ) : null}
    </>
  );
}

export default function PayHomeScreen() {
  const session = useSession();
  const api = useApi();
  const invited = useCallback(() => hasInvites(api.recipientInvites), [api]);
  return <PayHomeView model={usePayModel()} me={partyIdOf(session.accessToken()) ?? ''} invited={invited} />;
}

export function PayHomeView({ model, me, invited }: { model: PayModel; me: string; invited?: () => Promise<boolean> }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const router = useRouter();
  useEffect(() => {
    void model.load();
    void model.loadOffers();
    return () => model.leave();
  }, [model]);
  const [sentInvites, setSentInvites] = useState(false);
  useEffect(() => {
    let left = false;
    void invited?.().then((any) => {
      if (!left) setSentInvites(any);
    });
    return () => void (left = true);
  }, [invited]);
  const owed = inboxView(s.requests, me).owed.filter((r) => !onItsWay(r)).length;
  if (s.mode === 'loading') {
    return (
      <Screen title={t('pay.title', locale)} testID="screen-pay">
        <PerDiemNotice model={model} />
        <Skeleton />
      </Screen>
    );
  }
  return (
    <Screen title={t('pay.title', locale)} testID="screen-pay" footer={<Button label={t('pay.home.send', locale)} onPress={() => router.push('/pay/recipient')} testID="pay-send" />}>
      <PerDiemNotice model={model} />
      {s.error ? <PayErrorBanner error={s.error} testID="pay-error" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice.key, locale, s.notice.vars)} testID="pay-notice" /> : null}
      <Card testID="pay-balance">
        <Txt variant="caption" tone="secondary">
          {t('pay.home.balance', locale)}
        </Txt>
        {(['ILS', 'USD'] as const).map((c) => (
          <Txt key={c} variant="title2">
            {formatMoney(available(s.accounts, c), locale)}
          </Txt>
        ))}
      </Card>
      <Card>
        <ListRow title={t('pay.home.request', locale)} icon={{ name: 'arrow-down-left', tint: 'green' }} onPress={() => router.push('/pay/request')} testID="pay-request" />
        <ListRow title={t('pay.home.split', locale)} icon={{ name: 'users', tint: 'pink' }} onPress={() => router.push('/pay/split')} testID="pay-split" />
        {s.canScan ? <ListRow title={t('pay.home.scan', locale)} icon={{ name: 'scan-line', tint: 'blue' }} onPress={() => void model.scan()} testID="pay-scan" /> : null}
        <ListRow title={t('pay.home.myCode', locale)} icon={{ name: 'qr-code', tint: 'blue' }} onPress={() => router.push('/pay/qr')} testID="pay-qr" />
        {sentInvites ? <ListRow title={t('pay.invites.title', locale)} icon={{ name: 'users', tint: 'green' }} onPress={() => router.push('/pay/invites')} testID="pay-invites" /> : null}
        <ListRow title={t('pay.home.inbox', locale)} icon={{ name: 'bell', tint: 'orange' }} {...(owed ? { value: t('pay.home.inboxOwed', locale, { n: owed }) } : {})} onPress={() => router.push('/pay/inbox')} testID="pay-inbox" last />
      </Card>
    </Screen>
  );
}
