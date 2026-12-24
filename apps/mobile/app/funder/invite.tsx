// P04 invite your child (T-0308): who, by text message or email, for the plan chosen in P01–P03; then the invites
// sent, with their state, and Send again or Cancel on an open one. Nothing is charged until the member accepts.
import { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { uuidv7 } from '@zuz/domain';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, EmptyState, Screen, SegmentedControl, Skeleton, TextField, Txt } from '../../src/components/index.ts';
import { Person } from '../../src/components/Person.tsx';
import { isolate, oneLine } from '../(tabs)/home.model.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useParams } from '../../src/navigation.ts';
import { useFlowEnd } from '../../src/flow-end.ts';
import { useTheme } from '../../src/theme.ts';
import { createFunderInviteModel, stateKey, type ContactKind, type FunderInviteModel } from './invite.model.ts';

const KINDS: readonly ContactKind[] = ['phone', 'email'];

export default function FunderInviteScreen() {
  const api = useApi();
  const params = useParams();
  const model = useMemo(() => createFunderInviteModel({ funder: api.funder, newKey: uuidv7, capabilities: () => api.club.getCapabilities() }, params['plan'] ?? ''), [api, params]);
  return <FunderInviteView model={model} />;
}

export function FunderInviteView({ model }: { model: FunderInviteModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  useEffect(() => void model.load(), [model]);
  // Sent ends the flow (T-1958): "Done" takes the place of Send until something is typed again.
  const sent = s.notice === 'funder.invite.sent';
  const leave = useFlowEnd(sent ? { href: '/funder/family' } : {});

  if (s.mode === 'loading') {
    return (
      <Screen title={t('funder.invite.title', locale)} testID="screen-funder-invite">
        <Skeleton />
      </Screen>
    );
  }
  if (s.mode === 'off') {
    return (
      <Screen title={t('funder.invite.title', locale)} testID="screen-funder-invite-off">
        <EmptyState title={t('funder.off.title', locale)} body={t('funder.off', locale)} />
      </Screen>
    );
  }
  const problem = (key: 'funder.invite.name.invalid' | 'funder.invite.phone.invalid' | 'funder.invite.email.invalid') => (s.problems.includes(key) ? { error: t(key, locale) } : {});
  const footer = sent ? (
    <Button label={t('common.done', locale)} onPress={leave} testID="flow-done" />
  ) : (
    <Button label={t('funder.invite.send', locale)} onPress={() => void model.send()} disabled={s.busy} testID="funder-invite-send" />
  );
  return (
    <Screen writing={s.busy} title={t('funder.invite.title', locale)} subtitle={t('funder.invite.subtitle', locale)} testID="screen-funder-invite" footer={footer}>
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="funder-invite-error" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="funder-invite-notice" /> : null}
      <TextField label={t('funder.invite.name', locale)} value={s.form.memberName} onChangeText={(memberName) => model.setForm({ memberName })} autoComplete="name" testID="funder-invite-name" {...problem('funder.invite.name.invalid')} />
      <SegmentedControl label={t('funder.invite.title', locale)} plainNames value={s.form.kind} onChange={(kind) => model.setForm({ kind })} options={KINDS.map((k) => ({ value: k, label: t(`funder.invite.kind.${k}`, locale), testID: `funder-invite-kind-${k}` }))} />
      {s.form.kind === 'phone' ? (
        <TextField label={t('funder.invite.phone', locale)} value={s.form.contact} onChangeText={(contact) => model.setForm({ contact })} keyboardType="phone-pad" autoComplete="tel" testID="funder-invite-phone" {...problem('funder.invite.phone.invalid')} />
      ) : (
        <TextField label={t('funder.invite.email', locale)} value={s.form.contact} onChangeText={(contact) => model.setForm({ contact })} keyboardType="email-address" autoCapitalize="none" autoComplete="email" testID="funder-invite-email" {...problem('funder.invite.email.invalid')} />
      )}
      <Card testID="funder-invite-list">
        <Txt variant="headline">{t('funder.invite.list', locale)}</Txt>
        {/* A list that was not read is not an empty one (T-1955). */}
        {s.mode === 'error' && s.sent.length === 0 ? (
          <>
            <Txt tone="secondary">{t('funder.invite.listFailed', locale)}</Txt>
            <Button label={t('common.retry', locale)} variant="secondary" onPress={() => void model.load()} testID="funder-invite-retry" />
          </>
        ) : s.sent.length === 0 ? (
          <Txt tone="secondary">{t('funder.invite.none', locale)}</Txt>
        ) : null}
        {s.sent.map((i) => (
          <View key={i.id} style={{ gap: th.space[2] }}>
            {/* The funder's own entry, as they typed it; the contact comes back masked. */}
            <Person name={i.memberName} title={`${isolate(oneLine(i.memberName))} · ${i.contact}`} subtitle={t(stateKey(i), locale)} testID={`funder-invite-${i.id}`} />
            {i.status === 'open' ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: th.space[2] }}>
                <Button label={t('funder.invite.resend', locale)} variant="tertiary" onPress={() => void model.resend(i.id)} disabled={s.busy} testID={`funder-invite-resend-${i.id}`} />
                <Button label={t('funder.invite.cancel', locale)} variant="tertiary" onPress={() => void model.cancel(i.id)} disabled={s.busy} testID={`funder-invite-cancel-${i.id}`} />
              </View>
            ) : null}
          </View>
        ))}
      </Card>
    </Screen>
  );
}
