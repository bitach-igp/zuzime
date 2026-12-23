// M04 for a funder's invite (T-0309): who pays, the plan and its price, Accept. Read signed in; a signed-out member
// signs in or up first and comes back here. Extra states: expired (or cancelled) and already accepted.
import { format } from '@zuz/domain';
import { useEffect, useMemo, useRef } from 'react';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, EmptyState, Screen, Skeleton, Txt } from '../../src/components/index.ts';
import { useHeld } from '../../src/components/Screen.tsx';
import { FLOW_HOME, useFlowEnd } from '../../src/flow-end.ts';
import { useDeclineLink } from '../../src/held-link.ts';
import { intlLocale, t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams, useRouter } from '../../src/navigation.ts';
import { useSession } from '../../src/session.ts';
import { createJoinModel, type JoinModel } from './join.model.ts';

export default function JoinScreen() {
  const api = useApi();
  const router = useRouter();
  const params = useParams();
  const session = useSession();
  const model = useMemo(() => createJoinModel({ api: api.funder, router, token: params['token'], signedIn: () => session.accessToken() !== undefined, capabilities: () => api.club.getCapabilities() }), [api, router, params, session]);
  return <JoinView model={model} />;
}

export function JoinView({ model }: { model: JoinModel }) {
  const router = useRouter();
  const s = useStore(model.store);
  const locale = useLocale();
  useEffect(() => void model.load(), [model]);
  // T-1949: this screen has no header back or tab bar, so a state with no control that leads away offers "Not now". It writes
  // nothing, and waits while an acceptance is out.
  const decline = useDeclineLink();
  // Gone by any route, a late answer moves nobody.
  const shown = useRef(model);
  shown.current = model;
  useEffect(() => () => shown.current.leave(), []);
  const stays = s.mode !== 'expired' && s.mode !== 'accepted';
  const leave = useFlowEnd({
    ...(stays ? { href: FLOW_HOME } : {}),
    blocked: s.busy,
    onEnd: () => {
      model.leave();
      decline();
    },
  });
  const held = useHeld(s.busy);
  const notNow = <Button label={t('common.notNow', locale)} variant="tertiary" onPress={leave} disabled={held} testID="join-leave" />;

  if (s.mode === 'loading') {
    return (
      <Screen title={t('join.title', locale)} testID="screen-join" footer={notNow}>
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'signin') {
    return (
      <Screen title={t('join.title', locale)} testID="screen-join-signin" footer={notNow}>
        <EmptyState icon="lock" title={t('join.signin.title', locale)} body={t('join.signin.body', locale)} action={<Button label={t('invite.signIn', locale)} onPress={model.signIn} testID="join-signin" />} />
      </Screen>
    );
  }
  if (s.mode === 'off') {
    return (
      <Screen title={t('join.title', locale)} testID="screen-join-off" footer={notNow}>
        <EmptyState title={t('funder.off.title', locale)} body={t('join.off', locale)} />
      </Screen>
    );
  }
  if (s.mode === 'expired' || s.mode === 'accepted' || s.mode === 'error') {
    const funder = s.preview?.funderName ?? '';
    return (
      <Screen title={t('join.title', locale)} testID={`screen-join-${s.mode}`} {...(s.mode === 'error' ? { footer: notNow } : {})}>
        {s.mode === 'error' ? (
          <Banner tone="danger" body={t(s.error ?? 'join.invalid', locale)} action={{ label: t('common.retry', locale), onPress: () => void model.load() }} />
        ) : (
          <EmptyState title={t(`join.${s.mode}.title`, locale)} body={t(`join.${s.mode}.body`, locale, { funder })} action={<Button label={t('common.continue', locale)} variant="secondary" onPress={() => router.replace('/')} />} />
        )}
      </Screen>
    );
  }
  const p = s.preview;
  return (
    <Screen
      title={t('join.title', locale)}
      subtitle={t('join.subtitle', locale, { funder: p?.funderName ?? '' })}
      testID="screen-join-open"
      footer={
        <>
          <Button label={t(s.busy ? 'invite.accepting' : 'join.accept', locale)} onPress={() => void model.accept()} loading={s.busy} testID="join-accept" />
          {notNow}
        </>
      }
    >
      {s.error ? <Banner tone="danger" body={t(s.error, locale, { funder: p?.funderName ?? '' })} testID="join-error" /> : null}
      {p ? (
        <Card testID="join-plan">
          {/* The funder's display name and the plan's name are other people's text, shown as written. */}
          <Txt variant="section">{p.planName}</Txt>
          <Txt>{t('funder.plan.price', locale, { price: format(p.price, intlLocale(locale)), months: p.termMonths })}</Txt>
          <Txt tone="secondary">{t('join.paidBy', locale, { funder: p.funderName })}</Txt>
        </Card>
      ) : null}
    </Screen>
  );
}
