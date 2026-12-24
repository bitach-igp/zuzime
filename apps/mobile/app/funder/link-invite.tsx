// The funder's free invite (T-1375, REQ-WAL-015): who, by text message or email; then the open invites, each with
// Cancel. The invite lets the member choose this funder later; it never moves money.
import { useEffect, useMemo } from 'react';
import { View } from 'react-native';
import { uuidv7 } from '@zuz/domain';
import { useApi } from '../../src/api.ts';
import { Banner, Button, Card, Screen, SegmentedControl, Skeleton, TextField, Txt } from '../../src/components/index.ts';
import { Person } from '../../src/components/Person.tsx';
import { isolate, oneLine } from '../(tabs)/home.model.ts';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { useTheme } from '../../src/theme.ts';
import { createLinkInviteModel, type ContactKind, type LinkInviteModel } from './link-invite.model.ts';

const KINDS: readonly ContactKind[] = ['phone', 'email'];

export default function LinkInviteScreen() {
  const api = useApi();
  const router = useRouter();
  const model = useMemo(() => createLinkInviteModel({ links: api.fundingLinks, router, newKey: uuidv7 }), [api, router]);
  return <LinkInviteView model={model} />;
}

export function LinkInviteView({ model }: { model: LinkInviteModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  useEffect(() => void model.load(), [model]);

  const title = t('linkInvite.title', locale);
  if (s.mode === 'loading') {
    return (
      <Screen title={title} testID="screen-link-invite">
        <Skeleton />
      </Screen>
    );
  }
  const problem = (key: 'funder.invite.name.invalid' | 'funder.invite.phone.invalid' | 'funder.invite.email.invalid') => (s.problems.includes(key) ? { error: t(key, locale) } : {});
  const date = (iso: string) => new Date(iso).toLocaleDateString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short' });
  return (
    <Screen writing={s.busy} title={title} testID="screen-link-invite" footer={<Button label={t('linkInvite.send', locale)} onPress={() => void model.send()} disabled={s.busy} testID="link-invite-send" />}>
      <Txt tone="secondary" testID="link-invite-about">
        {t('linkInvite.about', locale)}
      </Txt>
      {s.error ? <Banner tone="danger" body={t(s.error, locale)} testID="link-invite-error" /> : null}
      {s.needsVerify ? <Button label={t('linkInvite.verify.action', locale)} variant="secondary" onPress={() => model.verify()} testID="link-invite-verify" /> : null}
      {s.notice ? <Banner tone="success" body={t(s.notice, locale)} testID="link-invite-notice" /> : null}
      <TextField label={t('linkInvite.name', locale)} value={s.form.memberName} onChangeText={(memberName) => model.setForm({ memberName })} autoComplete="name" testID="link-invite-name" {...problem('funder.invite.name.invalid')} />
      <SegmentedControl label={title} plainNames value={s.form.kind} onChange={(kind) => model.setForm({ kind })} options={KINDS.map((k) => ({ value: k, label: t(`funder.invite.kind.${k}`, locale), testID: `link-invite-kind-${k}` }))} />
      {s.form.kind === 'phone' ? (
        <TextField label={t('linkInvite.phone', locale)} value={s.form.contact} onChangeText={(contact) => model.setForm({ contact })} keyboardType="phone-pad" autoComplete="tel" testID="link-invite-phone" {...problem('funder.invite.phone.invalid')} />
      ) : (
        <TextField label={t('linkInvite.email', locale)} value={s.form.contact} onChangeText={(contact) => model.setForm({ contact })} keyboardType="email-address" autoCapitalize="none" autoComplete="email" testID="link-invite-email" {...problem('funder.invite.email.invalid')} />
      )}
      {s.open.length > 0 ? (
        <Card testID="link-invite-list">
          {s.open.map((i) => (
            <View key={i.id} style={{ gap: th.space[2] }}>
              {/* The name is as the funder typed it (untrusted text, rendered literally); the contact comes back masked. */}
              <Person name={i.memberName} title={t('linkInvite.openRow', locale, { name: isolate(oneLine(i.memberName)), contact: i.contact })} subtitle={t('linkInvite.expires', locale, { date: date(i.expiresAt) })} testID={`link-invite-row-${i.id}`} />
              <Button label={t('linkInvite.cancel', locale)} variant="tertiary" onPress={() => void model.cancel(i.id)} disabled={s.busy} testID={`link-invite-cancel-${i.id}`} />
            </View>
          ))}
        </Card>
      ) : null}
    </Screen>
  );
}
