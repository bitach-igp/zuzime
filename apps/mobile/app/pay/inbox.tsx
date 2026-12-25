// M18 request inbox: what the member owes (pay or decline) and what they asked for, then history.
// Names and notes are other members' text. A name is shown in its own run; a note is a marked line of its own, apart from the app's (T-2206).
// T-1960: paying like an earlier send asks first; a screen that was left while the lists were read pays nothing.
import { useEffect } from 'react';
import { View } from 'react-native';
import type { PaymentRequest } from '../../src/api.ts';
import { Banner, Button, Card, EmptyState, ListRow, Screen, SectionTitle, Skeleton, Txt } from '../../src/components/index.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useTheme } from '../../src/theme.ts';
import { useSession } from '../../src/session.ts';
import { RepeatNotice } from './confirm.tsx';
import { PerDiemNotice, usePayModel } from './index.tsx';
import { askedByLine, askLine, formatMoney, inboxView, noteLine, onItsWay, partyIdOf, type PayModel } from './pay.model.ts';

/** Its own element, so it is seen and read out apart from the lines the app wrote. */
function Note({ r }: { r: PaymentRequest }) {
  const line = noteLine(r, useLocale());
  return line ? (
    <Txt tone="secondary" testID={`inbox-note-${r.id}`}>
      {line}
    </Txt>
  ) : null;
}

export default function InboxScreen() {
  const session = useSession();
  return <InboxView model={usePayModel()} me={partyIdOf(session.accessToken()) ?? ''} />;
}

export function InboxView({ model, me }: { model: PayModel; me: string }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  useEffect(() => {
    void model.load();
    return () => model.leave();
  }, [model]);
  if (s.mode === 'loading') {
    return (
      <Screen title={t('pay.inbox.title', locale)} testID="screen-pay-inbox">
        <PerDiemNotice model={model} />
        <Skeleton />
      </Screen>
    );
  }
  const v = inboxView(s.requests, me);
  // T-1281 (REQ-PAY-003): a paid request can end held, and this screen is where it was sent from.
  const held = s.result?.state === 'pending_hold' && s.holdOver !== s.result.id ? s.result : undefined;
  const date = (iso: string) => new Date(iso).toLocaleDateString(locale === 'he' ? 'he-IL' : 'en-US');
  // To a screen reader each button says who asks and how much, after the words that are seen.
  const named = (action: string, r: (typeof v.owed)[number]) => `${action}. ${askLine(r, locale)}`;
  return (
    <Screen writing={s.busy} title={t('pay.inbox.title', locale)} testID="screen-pay-inbox">
      <PerDiemNotice model={model} />
      <RepeatNotice model={model} />
      {s.needsStepUp ? <Banner tone="info" body={t('pay.confirm.stepUp', locale)} testID="inbox-stepup" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="inbox-error" /> : null}
      {s.mode === 'error' ? <Button label={t('common.retry', locale)} variant="secondary" onPress={() => void model.load()} testID="inbox-retry" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice.key, locale, s.notice.vars)} testID="inbox-notice" /> : null}
      {held ? (
        <Card testID="inbox-hold">
          <Txt variant="title2">{formatMoney(held.amount, locale)}</Txt>
          {held.holdReleasesAt ? <Banner tone="warning" body={t('pay.hold.banner', locale, { until: new Date(held.holdReleasesAt).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US') })} /> : null}
          <Button label={t('pay.hold.cancel', locale)} variant="destructive" onPress={() => void model.cancelHold()} loading={s.busy} testID="inbox-cancel-hold" />
        </Card>
      ) : null}
      {s.mode === 'ready' && s.requests.length === 0 ? <EmptyState title={t('pay.inbox.empty.title', locale)} body={t('pay.inbox.empty.body', locale)} /> : null}
      {v.owed.length ? (
        <View testID="inbox-owed" style={{ gap: th.space[3] }}>
          <SectionTitle title={t('pay.inbox.owed', locale)} />
          {v.owed.map((r) => (
            <Card key={r.id} testID={`inbox-owed-${r.id}`}>
              <Txt variant="title2">{askLine(r, locale)}</Txt>
              <Note r={r} />
              {onItsWay(r) ? (
                <Banner tone="info" body={t('pay.inbox.onItsWay.owed', locale)} />
              ) : (
                <>
                  <Txt variant="caption" tone="secondary">
                    {t('pay.inbox.expires', locale, { date: date(r.expiresAt) })}
                  </Txt>
                  <Button label={t('pay.inbox.pay', locale, { amount: formatMoney(r.amount, locale) })} onPress={() => void model.payRequest(r.id)} accessibilityLabel={named(t('pay.inbox.pay', locale, { amount: formatMoney(r.amount, locale) }), r)} loading={s.busy} testID={`inbox-pay-${r.id}`} />
                  <Button label={t('pay.inbox.decline', locale)} variant="tertiary" accessibilityLabel={named(t('pay.inbox.decline', locale), r)} onPress={() => void model.declineRequest(r.id)} disabled={s.busy} testID={`inbox-decline-${r.id}`} />
                </>
              )}
            </Card>
          ))}
        </View>
      ) : null}
      {v.asked.length ? (
        <View testID="inbox-asked" style={{ gap: th.space[3] }}>
          <SectionTitle title={t('pay.inbox.asked', locale)} />
          {v.asked.map((r) => (
            <Card key={r.id} testID={`inbox-asked-${r.id}`}>
              <ListRow title={formatMoney(r.amount, locale)} {...(onItsWay(r) ? {} : { trailing: t('pay.inbox.expires', locale, { date: date(r.expiresAt) }) })} last />
              <Note r={r} />
              {onItsWay(r) ? (
                <Banner tone="info" body={t('pay.inbox.onItsWay.asked', locale)} />
              ) : s.confirmingCancel === r.id ? (
                <>
                  <Banner tone="warning" body={t('pay.inbox.cancel.confirm', locale)} testID={`inbox-cancel-confirm-${r.id}`} />
                  <Button label={t('pay.inbox.cancel.yes', locale)} variant="destructive" onPress={() => void model.cancelRequest(r.id)} loading={s.busy} testID={`inbox-cancel-yes-${r.id}`} />
                  <Button label={t('pay.inbox.cancel.keep', locale)} variant="tertiary" onPress={() => model.keepRequest()} disabled={s.busy} testID={`inbox-cancel-keep-${r.id}`} />
                </>
              ) : (
                <Button label={t('pay.inbox.cancel', locale)} variant="tertiary" onPress={() => model.askCancelRequest(r.id)} accessibilityLabel={t('pay.inbox.cancel.label', locale, { amount: formatMoney(r.amount, locale) })} disabled={s.busy} testID={`inbox-cancel-${r.id}`} />
              )}
            </Card>
          ))}
        </View>
      ) : null}
      {v.history.length ? (
        <Card testID="inbox-history">
          {v.history.map((r, i) => {
            // T-1281 (REQ-PAY-004): an expired request has a way on. Who asked can ask again; the other is told to have them ask.
            const expired = r.status === 'expired';
            const mine = r.requesterPartyId === me;
            // The app's lines, each on its own; the note follows as an element of its own.
            const subtitle = [askedByLine(r, locale), expired && !mine ? t('pay.inbox.expired.theirs', locale) : undefined].filter(Boolean).join('\n');
            return (
              <View key={r.id}>
                <ListRow title={formatMoney(r.amount, locale)} {...(subtitle ? { subtitle } : {})} trailing={t(`pay.inbox.status.${r.status}`, locale)} last={i === v.history.length - 1} />
                <Note r={r} />
                {expired && mine ? <Button label={t('pay.inbox.askAgain', locale)} variant="tertiary" accessibilityLabel={t('pay.inbox.askAgain.label', locale, { amount: formatMoney(r.amount, locale) })} onPress={() => model.askAgain(r.id)} testID={`inbox-again-${r.id}`} /> : null}
              </View>
            );
          })}
        </Card>
      ) : null}
    </Screen>
  );
}
