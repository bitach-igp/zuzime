// Settings, "Passkeys and devices" (T-1746, REQ-AUTH-006, REQ-AUTH-007): the member's passkeys, then the devices signed in, each with the
// one action it has, and "Add a passkey" (T-1747) where the platform can make one. The question opens under its own row and says what ends
// and what stays. A name is the member's own text, never a link.
import { useEffect, useMemo, type ReactElement } from 'react';
import { View } from 'react-native';
import { useApi, type MemberDevice, type MemberPasskey } from '../../src/api.ts';
import { Banner, Button, Card, ListRow, Screen, SectionTitle, Skeleton, Txt } from '../../src/components/index.ts';
import { useDevice } from '../../src/device.ts';
import { intlLocale, t, useLocale, type CopyKey, type Locale } from '../../src/i18n.ts';
import { useStore } from '../../src/model.ts';
import { useAuthenticator } from '../../src/passkeys.ts';
import { useSession } from '../../src/session.ts';
import { useTheme } from '../../src/theme.ts';
import { isolate, memberName } from '../(tabs)/home.model.ts';
import { partyIdOf } from '../pay/pay.model.ts';
import { canRemovePasskey, createPasskeysModel, passkeyKey, type PasskeysModel, type Section, type Target } from './passkeys.model.ts';

export default function PasskeysScreen() {
  const { passkeysAndDevices } = useApi();
  const session = useSession();
  const authenticator = useAuthenticator();
  const deviceName = useDevice().info.model;
  const account = partyIdOf(session.accessToken());
  // Another member gets a new model, so nothing read for the one before is drawn.
  const model = useMemo(() => createPasskeysModel(passkeysAndDevices, { session, authenticator, deviceName }), [passkeysAndDevices, session, authenticator, deviceName, account]);
  return <PasskeysView model={model} />;
}

const day = (iso: string, locale: Locale): string => new Date(iso).toLocaleDateString(intlLocale(locale), { day: 'numeric', month: 'short', year: 'numeric' });

/** What the server stores for a registration that sends no `deviceName`, as a browser's: on a list of devices it names none of them. */
const STORED_WITHOUT_A_NAME = 'This device';
/** The name a member gave, drawn as every member's name is; undefined when there is none. */
const givenName = (name: string | undefined): string | undefined => {
  const cleaned = name === undefined ? undefined : memberName({ counterparty: name });
  return cleaned === isolate(STORED_WITHOUT_A_NAME) ? undefined : cleaned;
};
const passkeyName = (p: MemberPasskey, locale: Locale): string => givenName(p.deviceName) ?? t('passkeys.unnamed', locale, { hint: `\u2066${p.credentialIdHint}\u2069` });
const deviceName = (d: MemberDevice, locale: Locale): string => givenName(d.name) ?? t(d.current ? 'passkeys.thisDevice' : 'devices.unnamed', locale);

/** What a row's action is called, what it asks, and what it does. */
interface Action {
  target: Target;
  label: CopyKey;
  ask: CopyKey;
  about: CopyKey;
  testID: string;
}

interface Row {
  key: string;
  testID: string;
  name: string;
  subtitle: string;
  here: boolean;
  action?: Action | undefined;
}

export function PasskeysView({ model }: { model: PasskeysModel }) {
  const s = useStore(model.store);
  const locale = useLocale();
  const th = useTheme();
  useEffect(() => void model.load(), [model]);
  const waiting = s.busy || s.adding || s.reading;
  const thisDevice = t('passkeys.thisDevice', locale);

  const passkeyRow = (p: MemberPasskey, i: number): Row => ({
    key: passkeyKey(p),
    testID: `passkeys-passkey-${i}`,
    name: passkeyName(p, locale),
    subtitle: [t('passkeys.added', locale, { date: day(p.createdAt, locale) }), ...(p.lastUsedAt ? [t('passkeys.used', locale, { date: day(p.lastUsedAt, locale) })] : [])].join(' · '),
    here: p.currentDevice,
    action: canRemovePasskey(s)
      ? { target: { kind: 'passkey', key: passkeyKey(p) }, label: 'passkeys.remove', ask: 'passkeys.remove.ask', about: p.currentDevice ? 'passkeys.remove.here' : 'passkeys.remove.there', testID: `passkeys-remove-${i}` }
      : undefined,
  });
  const deviceRow = (d: MemberDevice, i: number): Row => ({
    key: d.deviceId,
    testID: `passkeys-device-${i}`,
    name: deviceName(d, locale),
    subtitle: t('devices.lastSeen', locale, { date: day(d.lastSeenAt, locale) }),
    here: d.current,
    action: d.current ? undefined : { target: { kind: 'device', key: d.deviceId }, label: 'devices.signOut', ask: 'devices.signOut.ask', about: 'devices.signOut.about', testID: `passkeys-sign-out-${i}` },
  });

  const card = (r: Row): ReactElement => {
    const open = r.action && s.confirming?.kind === r.action.target.kind && s.confirming.key === r.action.target.key;
    return (
      <Card key={r.key}>
        <ListRow title={r.name} subtitle={r.subtitle} {...(r.here && r.name !== thisDevice ? { value: thisDevice } : {})} last testID={r.testID} />
        {r.action && !open ? (
          <Button
            label={t(r.action.label, locale)}
            accessibilityLabel={`${t(r.action.label, locale)}: ${r.name}`}
            variant="secondary"
            onPress={() => model.ask(r.action!.target)}
            disabled={waiting}
            testID={r.action.testID}
          />
        ) : null}
        {r.action && open ? (
          <Card testID="passkeys-confirm">
            <Txt variant="headline" accessibilityLiveRegion="polite">
              {t(r.action.ask, locale, { name: r.name })}
            </Txt>
            <Txt>{t(r.action.about, locale)}</Txt>
            <Button label={t(r.action.label, locale)} variant="destructive" onPress={() => void model.confirm()} loading={s.busy} disabled={s.reading} testID="passkeys-confirm-yes" />
            <Button label={t('common.cancel', locale)} variant="secondary" onPress={model.cancel} disabled={waiting} testID="passkeys-confirm-no" />
          </Card>
        ) : null}
      </Card>
    );
  };

  const section = <T,>(list: 'passkeys' | 'devices', kind: Target['kind'], { mode, error, items }: Section<T>, row: (item: T, i: number) => Row, note: ReactElement | null) => (
    <View style={{ gap: th.space[3] }}>
      <SectionTitle title={t(`${list}.list`, locale)} />
      {s.line?.kind === kind ? <Banner tone={s.line.tone} body={t(s.line.key, locale)} testID="passkeys-line" /> : null}
      {mode === 'loading' ? <Skeleton /> : null}
      {mode === 'error' ? (
        <>
          <Banner tone="danger" body={t(error ?? 'common.error.generic', locale)} testID={`passkeys-${list}-error`} />
          <Button label={t('common.retry', locale)} variant="secondary" onPress={() => void model.retry(list)} disabled={waiting} testID={`passkeys-${list}-retry`} />
        </>
      ) : null}
      {items.map((item, i) => card(row(item, i)))}
      {note}
    </View>
  );

  return (
    <Screen writing={s.busy || s.adding} title={t('passkeys.title', locale)} testID="screen-passkeys">
      {section(
        'passkeys',
        'passkey',
        s.passkeys,
        passkeyRow,
        <>
          {s.passkeys.items.length === 1 ? (
            <Txt tone="secondary" testID="passkeys-only">
              {t('passkeys.only', locale)}
            </Txt>
          ) : null}
          {s.canAdd ? <Button label={t('passkeys.add', locale)} onPress={() => void model.add()} loading={s.adding} disabled={s.busy || s.reading} testID="passkeys-add" /> : null}
        </>,
      )}
      {section(
        'devices',
        'device',
        s.devices,
        deviceRow,
        s.devices.items.some((d) => d.current) ? (
          <Txt tone="secondary" testID="passkeys-use-sign-out">
            {t('devices.useSignOut', locale, { signOut: t('signOut.entry', locale) })}
          </Txt>
        ) : null,
      )}
    </Screen>
  );
}
