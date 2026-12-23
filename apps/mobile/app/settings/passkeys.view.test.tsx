// @vitest-environment jsdom
// T-1746 (REQ-AUTH-006, REQ-AUTH-007): "Passkeys and devices" as drawn in English and Hebrew: the rows, this device, a name as it was
// written, the question before each removal, the last passkey, and the Settings row that leads here. T-1747 (REQ-AUTH-006): "Add a passkey".
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiProvider, type Api, type MemberDevice, type MemberPasskey, type PasskeysAndDevicesApi } from '../../src/api.ts';
import { DeviceProvider, fakeDevice } from '../../src/device.ts';
import { COPY, intlLocale, LocaleProvider, t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { AuthenticatorProvider, fakeAuthenticator, PasskeyCancelled, type Authenticator } from '../../src/passkeys.ts';
import { memorySession, SessionProvider } from '../../src/session.ts';
import PasskeysScreen from './passkeys.tsx';

afterEach(cleanup);
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

const MARKUP = '<a href="https://evil.example">Laptop</a>';
const phone: MemberPasskey = { credentialIdHint: 'aaa111', deviceName: 'My phone', createdAt: '2026-12-01T12:00:00Z', lastUsedAt: '2026-12-20T12:00:00Z', currentDevice: true };
const laptop: MemberPasskey = { credentialIdHint: 'bbb222', deviceName: MARKUP, createdAt: '2026-11-01T12:00:00Z', currentDevice: false };
const nameless: MemberPasskey = { credentialIdHint: '-_c333', createdAt: '2026-10-01T12:00:00Z', currentDevice: false };
const here: MemberDevice = { deviceId: 'd-here', name: 'My phone', firstSeenAt: '2026-12-01T12:00:00Z', lastSeenAt: '2026-12-20T12:00:00Z', current: true };
const there: MemberDevice = { deviceId: 'd-there', name: MARKUP, firstSeenAt: '2026-11-01T12:00:00Z', lastSeenAt: '2026-12-02T12:00:00Z', current: false };
const unnamed: MemberDevice = { deviceId: 'd-other', firstSeenAt: '2026-10-01T12:00:00Z', lastSeenAt: '2026-10-02T12:00:00Z', current: false };

const fresh: MemberPasskey = { credentialIdHint: 'ddd444', deviceName: 'Pixel 8', createdAt: '2026-12-22T12:00:00Z', currentDevice: true };
const MEMBER = '00000000-0000-7000-8000-000000000001';
const accessToken = `h.${btoa(JSON.stringify({ sub: MEMBER }))}.s`;

async function mount(locale: Locale, o: { passkeys?: MemberPasskey[]; devices?: MemberDevice[]; api?: Partial<PasskeysAndDevicesApi>; authenticator?: Authenticator; model?: string } = {}) {
  let passkeys = o.passkeys ?? [phone, laptop, nameless];
  let devices = o.devices ?? [here, there, unnamed];
  const calls: string[] = [];
  const passkeysAndDevices: PasskeysAndDevicesApi = {
    passkeys: async () => ({ items: passkeys }),
    devices: async () => ({ items: devices }),
    removePasskey: async (hint) => void (calls.push(`passkey ${hint}`), (passkeys = passkeys.filter((k) => k.credentialIdHint !== hint))),
    removeDevice: async (id) => void (calls.push(`device ${id}`), (devices = devices.filter((d) => d.deviceId !== id))),
    startPasskey: async (...input) => {
      calls.push(`add ${JSON.stringify(input)}`);
      return { options: {}, store: async () => void (passkeys = [fresh, ...passkeys]) };
    },
    ...o.api,
  };
  const session = memorySession('install-1');
  session.signIn({ accessToken, refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });
  render(
    <RouterProvider value={memoryRouter('/settings/passkeys')}>
      <LocaleProvider value={locale}>
        <ApiProvider value={{ passkeysAndDevices } as unknown as Api}>
          <SessionProvider value={session}>
            <DeviceProvider value={fakeDevice(o.model ? { model: o.model } : {})}>
              <AuthenticatorProvider value={o.authenticator ?? fakeAuthenticator()}>
                <PasskeysScreen />
              </AuthenticatorProvider>
            </DeviceProvider>
          </SessionProvider>
        </ApiProvider>
      </LocaleProvider>
    </RouterProvider>,
  );
  await settle();
  return { calls };
}
const press = async (id: string) => {
  fireEvent.click(screen.getByTestId(id));
  await settle();
};
const text = (id: string) => screen.getByTestId(id).textContent ?? '';
const gone = (id: string) => screen.queryByTestId(id);
const page = () => text('screen-passkeys');
const own = (name: string) => `\u2068${name}\u2069`;

for (const locale of ['en', 'he'] as const) {
  const c = COPY[locale];
  const day = (iso: string) => new Date(iso).toLocaleDateString(intlLocale(locale), { day: 'numeric', month: 'short', year: 'numeric' });
  const say = (key: CopyKey, vars: Record<string, string> = {}) => t(key, locale, vars);

  describe(`Passkeys and devices in ${locale === 'en' ? 'English' : 'Hebrew, right to left'} (T-1746)`, () => {
    it('shows each passkey with its name or its hint, when it was added and last used, and this device', async () => {
      await mount(locale);
      expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual([c['passkeys.title'], c['passkeys.list'], c['devices.list']]);
      expect(text('passkeys-passkey-0')).toBe(`${own('My phone')}${say('passkeys.added', { date: day(phone.createdAt) })} · ${say('passkeys.used', { date: day(phone.lastUsedAt!) })}${c['passkeys.thisDevice']}`);
      expect(text('passkeys-passkey-1')).toBe(`${own(MARKUP)}${say('passkeys.added', { date: day(laptop.createdAt) })}`);
      expect(text('passkeys-passkey-2')).toContain(say('passkeys.unnamed', { hint: '\u2066-_c333\u2069' }));
      expect(page()).not.toMatch(/\{\w+\}|(passkeys|devices)\.\w/);
      expect(getComputedStyle(screen.getByText(c['devices.useSignOut'].replace('{signOut}', c['signOut.entry']))).direction).toBe(locale === 'he' ? 'rtl' : 'ltr');
    });

    it('shows each device with its name or "Another device", and what its date is', async () => {
      await mount(locale);
      expect(text('passkeys-device-0')).toBe(`${own('My phone')}${say('devices.lastSeen', { date: day(here.lastSeenAt) })}${c['passkeys.thisDevice']}`);
      expect(text('passkeys-device-1')).toBe(`${own(MARKUP)}${say('devices.lastSeen', { date: day(there.lastSeenAt) })}`);
      expect(text('passkeys-device-2')).toContain(c['devices.unnamed']);
    });

    it('a name with markup shows as written, never as a link', async () => {
      await mount(locale);
      expect(page()).toContain(MARKUP);
      expect(screen.getByTestId('screen-passkeys').querySelector('a')).toBeNull();
      await press('passkeys-remove-1');
      expect(text('passkeys-confirm')).toContain(MARKUP);
      expect(screen.getByTestId('screen-passkeys').querySelector('a')).toBeNull();
    });

    // What a row that is not the one in use is called when `stored` is its name.
    const calledAs = async (stored: string) => {
      await mount(locale, { passkeys: [phone, { ...laptop, deviceName: stored }], devices: [here, { ...there, name: stored }] });
      const titles = [text('passkeys-passkey-1').split(say('passkeys.added', { date: day(laptop.createdAt) }))[0], text('passkeys-device-1').split(say('devices.lastSeen', { date: day(there.lastSeenAt) }))[0]];
      await press('passkeys-remove-1');
      const asks = [text('passkeys-confirm')];
      await press('passkeys-sign-out-1');
      asks.push(text('passkeys-confirm'));
      cleanup();
      return { titles, asks };
    };
    const hintName = say('passkeys.unnamed', { hint: '\u2066bbb222\u2069' });

    it.each([['the name the server stores when none was sent', 'This device'], ['the same with an invisible character', 'This device\u200B '], ['only invisible characters', '\u200B\u2069 \u202E']])('%s is no name, on a passkey and on a device', async (_what, stored) => {
      const { titles, asks } = await calledAs(stored);
      expect(titles).toEqual([hintName, c['devices.unnamed']]);
      expect(asks[0]).toContain(say('passkeys.remove.ask', { name: hintName }));
      expect(asks[1]).toContain(say('devices.signOut.ask', { name: c['devices.unnamed'] }));
    });

    it('a name is one line, without control or direction characters', async () => {
      const { titles, asks } = await calledAs('\u2069\u202EOld\n\u200Blaptop\u0007');
      expect(titles).toEqual([own('Old laptop'), own('Old laptop')]);
      expect(asks[0]).toContain(say('passkeys.remove.ask', { name: own('Old laptop') }));
      expect(asks[1]).toContain(say('devices.signOut.ask', { name: own('Old laptop') }));
    });

    it('the device in use has no sign-out, and a line points to the one in Settings', async () => {
      await mount(locale);
      expect(gone('passkeys-sign-out-0')).toBeNull();
      expect(text('passkeys-use-sign-out')).toContain(c['signOut.entry']);
      expect(text('passkeys-use-sign-out')).toContain(c['settings.title']);
    });

    it('the device in use is called this device when it has no name', async () => {
      await mount(locale, { devices: [{ deviceId: here.deviceId, firstSeenAt: here.firstSeenAt, lastSeenAt: here.lastSeenAt, current: true }] });
      expect(text('passkeys-device-0')).toBe(`${c['passkeys.thisDevice']}${say('devices.lastSeen', { date: day(here.lastSeenAt) })}`);
    });

    it('each button names its row for a screen reader', async () => {
      await mount(locale);
      const names = screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'));
      expect(names).toEqual([
        ...[own('My phone'), own(MARKUP), say('passkeys.unnamed', { hint: '\u2066-_c333\u2069' })].map((n) => `${c['passkeys.remove']}: ${n}`),
        c['passkeys.add'],
        ...[own(MARKUP), c['devices.unnamed']].map((n) => `${c['devices.signOut']}: ${n}`),
      ]);
    });

    it('asks before it removes a passkey of another device, and says what ends and what stays', async () => {
      const m = await mount(locale);
      await press('passkeys-remove-1');
      expect(text('passkeys-confirm')).toContain(say('passkeys.remove.ask', { name: own(MARKUP) }));
      expect(text('passkeys-confirm')).toContain(c['passkeys.remove.there']);
      expect(m.calls).toEqual([]);
      await press('passkeys-confirm-no');
      expect(gone('passkeys-confirm')).toBeNull();
      expect(m.calls).toEqual([]);
      await press('passkeys-remove-1');
      await press('passkeys-confirm-yes');
      expect(m.calls).toEqual(['passkey bbb222']);
      expect(text('passkeys-line')).toBe(c['passkeys.done']);
      expect(gone('passkeys-passkey-2')).toBeNull();
    });

    it('for the passkey of this device it says the member stays signed in here', async () => {
      await mount(locale);
      await press('passkeys-remove-0');
      expect(text('passkeys-confirm')).toContain(c['passkeys.remove.here']);
      expect(text('passkeys-confirm')).not.toContain(c['passkeys.remove.there']);
    });

    it('asks before it signs a device out, and says that its passkeys stay', async () => {
      const m = await mount(locale);
      await press('passkeys-sign-out-1');
      expect(text('passkeys-confirm')).toContain(say('devices.signOut.ask', { name: own(MARKUP) }));
      expect(text('passkeys-confirm')).toContain(c['devices.signOut.about']);
      expect(m.calls).toEqual([]);
      await press('passkeys-confirm-yes');
      expect(m.calls).toEqual(['device d-there']);
      expect(text('passkeys-line')).toBe(c['devices.done']);
    });

    it('with one passkey there is no removal, and a line says to add another first', async () => {
      await mount(locale, { passkeys: [phone] });
      expect(gone('passkeys-remove-0')).toBeNull();
      expect(text('passkeys-only')).toBe(c['passkeys.only']);
      cleanup();
      await mount(locale);
      expect(gone('passkeys-only')).toBeNull();
    });

    it('a cancelled passkey sheet says that nothing was changed, and the question stays', async () => {
      await mount(locale, { api: { removePasskey: () => Promise.reject(new PasskeyCancelled()) } });
      await press('passkeys-remove-1');
      await press('passkeys-confirm-yes');
      expect(text('passkeys-line')).toBe(c['signInMethods.error.cancelled']);
      expect(screen.getByTestId('passkeys-confirm')).toBeTruthy();
      expect(screen.getByTestId('passkeys-passkey-1')).toBeTruthy();
    });

    it('a list that cannot be read has its own "Try again", and the other list stays', async () => {
      let reads = 0;
      await mount(locale, { api: { devices: async () => (reads++ === 0 ? Promise.reject(new TypeError('offline')) : { items: [here] }) } });
      expect(text('passkeys-devices-error')).toBe(c['signInMethods.error.offline']);
      expect(screen.getByTestId('passkeys-passkey-0')).toBeTruthy();
      expect(gone('passkeys-use-sign-out')).toBeNull();
      await press('passkeys-devices-retry');
      expect(gone('passkeys-devices-error')).toBeNull();
      expect(screen.getByTestId('passkeys-device-0')).toBeTruthy();
    });

    it('"Add a passkey" adds this phone\'s, by its model name, then shows it and says so (T-1747)', async () => {
      const m = await mount(locale, { model: 'Pixel 8' });
      expect(text('passkeys-add')).toBe(c['passkeys.add']);
      await press('passkeys-add');
      expect(m.calls).toEqual([`add ${JSON.stringify([MEMBER, 'Pixel 8'])}`]);
      expect(text('passkeys-line')).toBe(c['passkeys.add.done']);
      expect(text('passkeys-passkey-0')).toContain(own('Pixel 8'));
    });

    it('while one is being added the button is busy and every other action is off (T-1747)', async () => {
      await mount(locale, { authenticator: { ...fakeAuthenticator(), create: () => new Promise(() => undefined) } });
      await press('passkeys-add');
      expect(screen.getByTestId('passkeys-add').getAttribute('aria-busy')).toBe('true');
      expect(screen.getAllByRole('button').filter((b) => b.getAttribute('aria-disabled') !== 'true')).toEqual([]);
    });

    it('a cancelled sheet shows no line, and the button is ready again (T-1747)', async () => {
      await mount(locale, { authenticator: fakeAuthenticator({ create: 'cancel' }) });
      await press('passkeys-add');
      expect(gone('passkeys-line')).toBeNull();
      expect(screen.getByTestId('passkeys-add').getAttribute('aria-disabled')).not.toBe('true');
    });

    it('a platform without passkeys has no such button (T-1747)', async () => {
      await mount(locale, { authenticator: { ...fakeAuthenticator(), supported: () => false } });
      expect(gone('passkeys-add')).toBeNull();
    });

    it('while a call is out every other action is off', async () => {
      await mount(locale, { api: { removePasskey: () => new Promise(() => undefined) } });
      await press('passkeys-remove-1');
      await press('passkeys-confirm-yes');
      const on = screen.getAllByRole('button').filter((b) => b.getAttribute('aria-disabled') !== 'true');
      expect(on.map((b) => b.getAttribute('data-testid'))).toEqual([]);
    });
  });
}

describe('Passkeys and devices, the screen itself (T-1746)', () => {
  it('after a change of member nothing of the earlier one is left', async () => {
    const token = (n: number) => `h.${btoa(JSON.stringify({ sub: `00000000-0000-7000-8000-00000000000${n}` }))}.s`;
    const signIn = (n: number) => session.signIn({ accessToken: token(n), refreshToken: 'r', accessExpiresAt: '2030-01-01T00:00:00Z' });
    const session = memorySession('install-1');
    signIn(1);
    let waits = false;
    const answer = <T,>(items: T[]) => (waits ? new Promise<{ items: T[] }>(() => undefined) : Promise.resolve({ items }));
    const api = { passkeysAndDevices: { passkeys: () => answer([phone, laptop]), devices: () => answer([here, there]) } } as unknown as Api;
    const [device, authenticator] = [fakeDevice(), fakeAuthenticator()];
    const tree = () => (
      <RouterProvider value={memoryRouter('/settings/passkeys')}>
        <ApiProvider value={api}>
          <SessionProvider value={session}>
            <DeviceProvider value={device}>
              <AuthenticatorProvider value={authenticator}>
                <PasskeysScreen />
              </AuthenticatorProvider>
            </DeviceProvider>
          </SessionProvider>
        </ApiProvider>
      </RouterProvider>
    );
    const view = render(tree());
    await settle();
    expect(page()).toContain('My phone');
    waits = true;
    signIn(2);
    view.rerender(tree());
    await settle();
    expect(page()).not.toContain('My phone');
  });
});

describe('the words of Passkeys and devices (T-1746)', () => {
  it('what a sign-out says of the passkeys is a fact about them, not a way to keep the device out', () => {
    expect(COPY.en['devices.signOut.about']).toBe('Its passkeys stay and can sign in there again. You can remove them above.');
    expect(COPY.he['devices.signOut.about']).toBe('מפתחות הגישה שלו נשארים, ואפשר להיכנס איתם שם שוב. אפשר להסיר אותם למעלה.');
  });

  it('no line says a device was "last used", and the unknown end claims neither', () => {
    expect(COPY.en['devices.lastSeen']).toMatch(/sign-in.*passkey/i);
    expect(COPY.en['devices.lastSeen']).not.toMatch(/used|active/i);
    for (const key of ['passkeys.error.unknown', 'devices.error.unknown'] as const) expect(COPY.en[key]).toMatch(/do not know/);
  });
});
