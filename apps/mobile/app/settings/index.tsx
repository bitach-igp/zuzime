// Settings (T-1945, REQ-UX-001, REQ-UX-003): the member's name, then every row Home's settings card had, in groups with its current
// value, and Close account apart at the end. The test ids keep their `home-` start. See settings.model.ts for the reads.
import { useEffect, useMemo } from 'react';
import { Platform, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { useApi } from '../../src/api.ts';
import { Avatar, Button, Card, ListRow, Screen, SectionTitle, Txt } from '../../src/components/index.ts';
import { useSignOutRow } from '../../src/components/SignOutRow.tsx';
import { t, useLocale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useRouter } from '../../src/navigation.ts';
import { useSession } from '../../src/session.ts';
import { useTheme } from '../../src/theme.ts';
import { partyIdOf } from '../pay/pay.model.ts';
import { useSharedAppearance } from './appearance.model.ts';
import { createSettingsModel, settingsGroups, type SettingsModel } from './settings.model.ts';

export default function SettingsScreen() {
  const api = useApi();
  const account = partyIdOf(useSession().accessToken());
  // Another member gets a new model, so nothing read for the one before is drawn.
  const model = useMemo(
    () => createSettingsModel({ preferences: api.preferences, displayName: api.displayName, recipientProfile: api.recipientProfile, qualification: api.qualification, referral: api.referral, signInMethods: api.signInMethods, capabilities: () => api.club.getCapabilities(), grants: api.grants, status: api.status }),
    [api, account],
  );
  return <SettingsView model={model} />;
}

export function SettingsView({ model }: { model: SettingsModel }) {
  const s = useStore(model.store);
  const theme = useStore(useSharedAppearance().store).theme;
  const locale = useLocale();
  const router = useRouter();
  const th = useTheme();
  // Read on each opening: a value changed on a screen behind a row is right on return.
  useEffect(() => model.load(), [model]);
  const signOutRow = useSignOutRow(model, { name: 'smartphone', tint: 'orange', small: true });
  return (
    <Screen title={t('settings.title', locale)} testID="screen-settings">
      <NameButton name={s.name} read={s.nameRead} onPress={() => router.push(model.nameHref)} />
      {settingsGroups(s, theme, locale).map((g) => (
        <View key={g.key} style={{ gap: th.space[2] }}>
          <SectionTitle title={g.title} small />
          <Card>
            {g.rows.map((r) => (
              <ListRow
                key={r.id}
                title={r.title}
                {...(r.value !== undefined ? { value: r.value } : {})}
                {...(r.hint !== undefined ? { accessibilityHint: r.hint } : {})}
                icon={{ name: r.icon, tint: r.tint, small: true }}
                onPress={() => router.push(r.href)}
                testID={r.id}
              />
            ))}
            {/* It acts where the other rows open a screen, and App always shows, so it waits for no read (T-1743). */}
            {g.key === 'settings.group.app' ? signOutRow : null}
          </Card>
        </View>
      ))}
      <Button label={t('close.entry', locale)} accessibilityHint={t('close.entry.hint', locale)} variant="quietDanger" onPress={() => router.push(model.closeHref)} testID="home-close" />
    </Screen>
  );
}

/** The avatar, the name others see and Edit, as one button. With large text or on a narrow phone Edit goes under the name. */
function NameButton({ name, read, onPress }: { name: string | undefined; read: boolean; onPress: () => void }) {
  const th = useTheme();
  const locale = useLocale();
  const { width, fontScale } = useWindowDimensions();
  const stacked = fontScale > 1.3 || width < 340;
  // On native the row mirrors with I18nManager; react-native-web needs the direction.
  const webDirection = Platform.OS === 'web' ? { direction: locale === 'he' ? ('rtl' as const) : ('ltr' as const) } : null;
  // A name not read is left out: only an answer with none says to add one. Member text, shown as written.
  const title = name ?? t(read ? 'settings.name.none' : 'home.yourName', locale);
  const hint = t('settings.name.hint', locale);
  const edit = (
    <Txt variant="label" tone="action">
      {t('settings.edit', locale)}
    </Txt>
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[title, hint, t('settings.edit', locale)].join(', ')}
      onPress={onPress}
      testID="home-your-name"
      style={({ pressed }) => [styles.name, { gap: th.space[3], minHeight: th.size.avatarLg, opacity: pressed ? 0.7 : 1 }, webDirection]}
    >
      <Avatar {...(name !== undefined ? { name } : {})} large />
      <View style={styles.text} testID="settings-name-text">
        {/* The member's name is its own run, so a name in the other writing direction keeps its order (as T-1751). */}
        <Txt variant="title2">{name !== undefined ? `\u2068${name}\u2069` : title}</Txt>
        <Txt variant="label" tone="secondary" style={styles.regular}>
          {hint}
        </Txt>
        {stacked ? edit : null}
      </View>
      {stacked ? null : edit}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  name: { flexDirection: 'row', alignItems: 'center' },
  text: { flex: 1 },
  regular: { fontWeight: '400' },
});
