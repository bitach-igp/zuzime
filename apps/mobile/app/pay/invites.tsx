// The invites the member sent (T-1757), newest first. The API answers no phone number, so date, time and amount tell two apart. "Send
// now" opens the ordinary send; nothing is sent from this screen.
import { useContext, useEffect, useMemo } from 'react';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, EmptyState, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { ConsentGateContext } from '../../src/consent.ts';
import { intlLocale, t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { PerDiemNotice, usePayModel } from './index.tsx';
import { createInvitesModel, type InvitesModel } from './invites.model.ts';
import { formatMoney, type PayModel } from './pay.model.ts';

export default function InvitesScreen() {
  const api = useApi();
  const router = useRouter();
  const gate = useContext(ConsentGateContext);
  const locale = useLocale();
  const pay = usePayModel();
  const model = useMemo(() => createInvitesModel({ invites: api.recipientInvites, pay, router, gate, locale }), [api, pay, router, gate, locale]);
  return <InvitesView model={model} pay={pay} />;
}

export function InvitesView({ model, pay }: { model: InvitesModel; pay: PayModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => {
    void model.load();
    return () => {
      model.leave();
      pay.leave();
    };
  }, [model, pay]);
  const when = (iso: string) => new Date(iso).toLocaleString(intlLocale(locale), { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    <Screen writing={s.busy} title={t('pay.invites.title', locale)} testID="screen-pay-invites">
      <PerDiemNotice model={pay} />
      {s.off ? <Banner tone="info" body={t('pay.invites.unavailable', locale)} testID="invites-off" /> : null}
      {s.error ? <Banner tone="danger" body={t(s.error.key, locale, s.error.vars)} testID="invites-error" /> : null}
      {s.mode === 'loading' ? <Skeleton /> : null}
      {s.mode === 'ready' && !s.off && s.items.length === 0 ? <EmptyState title={t('pay.invites.empty.title', locale)} body={t('pay.invites.empty.body', locale)} /> : null}
      {s.items.length ? (
        <Txt tone="secondary" testID="invites-how">
          {t('pay.invites.how', locale)}
        </Txt>
      ) : null}
      {s.items.map((i) => {
        const invited = t('pay.invites.invitedOn', locale, { date: when(i.createdAt) });
        const amount = i.amountHint ? formatMoney(i.amountHint, locale) : undefined;
        return (
          <Card key={i.id} testID={`invite-${i.id}`}>
            {amount ? <Txt variant="title2">{amount}</Txt> : null}
            <Txt variant="caption" tone="secondary">
              {invited}
            </Txt>
            {i.category ? <Txt tone="secondary">{t(`profile.category.${i.category}`, locale)}</Txt> : null}
            <Txt>{t(`pay.invites.state.${i.status}`, locale)}</Txt>
            {i.status === 'claimable' ? <Button label={t('pay.invites.send', locale)} accessibilityLabel={[t('pay.invites.send', locale), invited, amount].filter(Boolean).join('. ')} onPress={() => void model.sendNow(i.id)} loading={s.busy} testID={`invite-send-${i.id}`} /> : null}
          </Card>
        );
      })}
    </Screen>
  );
}
