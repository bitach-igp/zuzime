// @vitest-environment jsdom
// T-1844 REQ-NOT-001: the Notifications settings screen in English and Hebrew.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { NotificationPreferences, NotificationPreferencesPatch } from '../../src/api.ts';
import { COPY, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createSharedAppearance, SharedAppearanceProvider } from './appearance.model.ts';
import { SettingsView } from './index.tsx';
import { createSettingsModel } from './settings.model.ts';
import { createNotificationsModel } from './notifications.model.ts';
import { NotificationsView } from './notifications.tsx';

afterEach(cleanup);

const STORED: NotificationPreferences = { language: null, effectiveLanguage: 'he', optOut: ['marketing'], timeZone: 'America/New_York', quietHours: { start: '23:00', end: '07:00' }, alwaysOn: ['security', 'emergency'] };

async function mount(locale: Locale, initial: Partial<NotificationPreferences> = {}, opts: { loadFails?: boolean; hang?: boolean; phone?: string; refuse?: boolean; lost?: boolean } = {}) {
  const sent: NotificationPreferencesPatch[] = [];
  let stored: NotificationPreferences = { ...STORED, ...initial };
  let down = false;
  const model = createNotificationsModel({
    phoneTimeZone: () => opts.phone ?? STORED.timeZone,
    notificationPreferences: {
      get: async () => (opts.loadFails || down ? Promise.reject(new TypeError('offline')) : stored),
      set: async (patch) => {
        sent.push(patch);
        if (opts.hang) return new Promise<never>(() => undefined);
        if (opts.lost) {
          down = true;
          return Promise.reject(new TypeError('offline'));
        }
        if (opts.refuse) return Promise.reject(Object.assign(new Error('zone'), { code: 'VALIDATION_FAILED', status: 422 }));
        stored = { ...stored, ...patch };
        return stored;
      },
    },
  });
  render(
    <LocaleProvider value={locale}>
      <NotificationsView model={model} />
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { sent, model, reconnect: () => void (down = false) };
}
const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
const text = (id: string) => screen.getByTestId(id).textContent ?? '';
const icon = (id: string, name: string) => screen.getByTestId(id).querySelector(`img[src*="${name}"]`);
const SWITCHES = ['notifications-quiet', 'notifications-receive-money', 'notifications-receive-service', 'notifications-receive-marketing'];

describe('NotificationsView (T-1844)', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`renders the ${locale === 'he' ? 'Hebrew' : 'English'} copy`, async () => {
      await mount(locale);
      const c = COPY[locale];
      const all = text('screen-notifications');
      for (const key of ['notifications.title', 'notifications.language.title', 'notifications.language.hint', 'notifications.receive.title', 'notifications.receive.hint', 'notifications.language.en', 'notifications.language.he'] as const) expect(all, key).toContain(c[key]);
      expect(text('notifications-language-same')).toContain(t('notifications.language.sameAs', locale, { language: c['notifications.language.he'] }));
      expect(text('notifications-zone')).toContain('America/New_York');
    });

    it(`${locale}: every switch has a label and a state for screen readers`, async () => {
      await mount(locale);
      const state = SWITCHES.map((id) => {
        const el = screen.getByTestId(id);
        expect(el.getAttribute('role'), id).toBe('switch');
        expect(el.getAttribute('aria-label'), id).toBeTruthy();
        return el.getAttribute('aria-checked');
      });
      expect(state).toEqual(['true', 'true', 'true', 'false']);
    });

    it(`${locale}: the quiet-hours hint names text messages and says that notifications arrive at any hour; the always-on line is there`, async () => {
      await mount(locale);
      const c = COPY[locale];
      expect(text('notifications-quiet')).toContain(c['notifications.quiet.hint']);
      expect(c['notifications.quiet.hint']).toMatch(locale === 'en' ? /some text messages.*arrive at any hour.*silent mode/i : /חלק מהודעות הטקסט.*בכל שעה.*שקט/);
      expect(text('notifications-always-on')).toBe(c['notifications.alwaysOn']);
    });
  }

  it('uses start and end edges only, so the layout mirrors right to left', () => {
    const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'notifications.tsx'), 'utf8');
    expect(source).not.toMatch(/\b(margin|padding|border)(Left|Right)\w*\b|[{,\s](left|right)\s*:|['"](left|right)['"]|row-reverse/);
    expect(source).not.toMatch(/<(Text|TextInput|View)\b/);
  });

  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: an unselected choice shows no chevron, and the time rows read their label and time`, async () => {
      await mount(locale);
      // The chosen row draws its check, so the icons are drawn by now; no choice has a chevron.
      await waitFor(() => expect(icon('notifications-language-same', 'check')).not.toBeNull());
      for (const id of ['same', 'en', 'he']) expect(icon(`notifications-language-${id}`, 'chevron'), id).toBeNull();
      for (const id of ['en', 'he']) expect(icon(`notifications-language-${id}`, 'check'), id).toBeNull();
      for (const [id, key, time] of [['notifications-from', 'notifications.quiet.from', /11:00\sPM|23:00/], ['notifications-to', 'notifications.quiet.to', /7:00/]] as const) {
        const label = screen.getByTestId(id).getAttribute('aria-label') ?? '';
        expect(label.startsWith(`${COPY[locale][key]}. `), label).toBe(true);
        expect(label).toMatch(time);
      }
      await press('notifications-from');
      await waitFor(() => expect(icon('notifications-time-23:00', 'check')).not.toBeNull());
      expect(screen.getByTestId('notifications-time-23:00').getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByTestId('notifications-time-06:30').getAttribute('aria-pressed')).toBe('false');
      expect(icon('notifications-time-06:30', 'check')).toBeNull();
      expect(icon('notifications-time-06:30', 'chevron')).toBeNull();
    });
  }

  it('says that a choice is saved and followed as messages are connected, promising no kind', () => {
    expect(COPY.en['notifications.receive.hint']).toBe('We save your choice. Messages will follow it as we connect them.');
    expect(COPY.he['notifications.receive.hint']).toMatch(/נשמרת.*ככל שנחבר/);
  });

  it('marks every control busy and disabled for screen readers while it saves', async () => {
    await mount('en', {}, { hang: true });
    const idle = (id: string) => [screen.getByTestId(id).getAttribute('aria-busy'), screen.getByTestId(id).getAttribute('aria-disabled')];
    const rows = ['notifications-language-same', 'notifications-language-en', 'notifications-language-he', 'notifications-from', 'notifications-to'];
    for (const id of rows) expect(idle(id), id).not.toContain('true');
    await press('notifications-receive-money');
    expect(screen.getByTestId('notifications-receive-money').getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('notifications-receive-service').getAttribute('aria-disabled')).not.toBe('true');
    await press('notifications-language-en');
    await press('notifications-quiet');
    for (const id of rows) expect(idle(id), id).toEqual(['true', 'true']);
  });

  it('words the unconfirmed choice so that it holds for one that was not sent', () => {
    expect(COPY.en['notifications.unconfirmed']).toBe('We could not confirm your choice. Check it and try again.');
    expect(COPY.he['notifications.unconfirmed']).toBe('לא הצלחנו לוודא את הבחירה שלכם. בדקו אותה ונסו שוב.');
  });

  it('offers a retry when a change could not be confirmed', async () => {
    const m = await mount('en', {}, { lost: true });
    await press('notifications-receive-money');
    expect(text('notifications-error')).toContain(COPY.en['notifications.unconfirmed']);
    expect(text('notifications-error')).toContain(COPY.en['common.retry']);
    m.reconnect();
    await act(async () => void fireEvent.click(screen.getByText(COPY.en['common.retry'])));
    expect(screen.queryByTestId('notifications-error')).toBeNull();
    expect(screen.getByTestId('notifications-receive-money')).toBeTruthy();
  });

  it('shows times with 12 hours in English and 24 in Hebrew', async () => {
    await mount('en');
    expect(text('notifications-from')).toMatch(/11:00\sPM/);
    expect(text('notifications-to')).toMatch(/7:00\sAM/);
    cleanup();
    await mount('he');
    expect(text('notifications-from')).toContain('23:00');
    expect(text('notifications-to')).toContain('7:00');
    expect(text('notifications-to')).not.toMatch(/AM|PM/);
  });

  it('does not offer the other end as a time, and keeps a stored time off the half hour', async () => {
    const m = await mount('en', { quietHours: { start: '23:00', end: '07:10' } });
    await press('notifications-from');
    expect(screen.queryByTestId('notifications-time-07:10')).toBeNull();
    expect(screen.getByTestId('notifications-time-07:00')).toBeTruthy();
    await press('notifications-to');
    expect(screen.queryByTestId('notifications-time-23:00')).toBeNull();
    expect(screen.getByTestId('notifications-time-07:10').getAttribute('aria-pressed')).toBe('true');
    await press('notifications-time-06:30');
    expect(m.sent).toEqual([{ quietHours: { start: '23:00', end: '06:30' } }]);
    expect(screen.queryByTestId('notifications-time-06:30')).toBeNull();
  });

  it('shows no times while quiet hours are off', async () => {
    await mount('en', { quietHours: null });
    expect(screen.getByTestId('notifications-quiet').getAttribute('aria-checked')).toBe('false');
    for (const id of ['notifications-from', 'notifications-to', 'notifications-zone']) expect(screen.queryByTestId(id)).toBeNull();
  });

  it('names no agreement language once the member chose one, and marks the choice', async () => {
    await mount('en', { language: 'en', effectiveLanguage: 'en' });
    expect(text('notifications-language-same')).toContain(COPY.en['notifications.language.same']);
    expect(text('notifications-language-same')).not.toContain('(');
    expect(screen.getByTestId('notifications-language-en').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('notifications-language-same').getAttribute('aria-pressed')).toBe('false');
  });

  it('sends the pressed choice', async () => {
    const m = await mount('en');
    await press('notifications-language-en');
    await press('notifications-receive-marketing');
    await press('notifications-quiet');
    expect(m.sent).toEqual([{ language: 'en' }, { optOut: [] }, { quietHours: { start: '23:00', end: '23:00' } }]);
  });

  it('is busy while a change saves', async () => {
    const m = await mount('en', {}, { hang: true });
    expect(screen.queryByTestId('notifications-saving')).toBeNull();
    await press('notifications-quiet');
    expect(screen.getByTestId('notifications-quiet').getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('notifications-saving')).toBeTruthy();
    await press('notifications-from');
    expect(screen.queryByTestId('notifications-time-06:30')).toBeNull();
    await press('notifications-language-en');
    await press('notifications-language-he');
    expect(m.sent).toHaveLength(1);
    expect(m.model.store.get().busy).toEqual(['quiet', 'language']);
  });

  it('shows the failure and a retry, and no switches', async () => {
    await mount('en', {}, { loadFails: true });
    expect(text('notifications-load-error')).toContain(COPY.en['common.error.generic']);
    expect(text('notifications-load-error')).toContain(COPY.en['common.retry']);
    for (const id of [...SWITCHES, 'notifications-language-same']) expect(screen.queryByTestId(id)).toBeNull();
  });
});

describe("NotificationsView, the phone's time zone (T-1844)", () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: offers the phone's zone under the stored one and stores it on the press`, async () => {
      const m = await mount(locale, {}, { phone: 'Asia/Tokyo' });
      expect(text('notifications-use-zone')).toBe(t('notifications.quiet.useZone', locale, { zone: 'Asia/Tokyo' }));
      expect(m.sent).toEqual([]);
      await press('notifications-use-zone');
      expect(m.sent).toEqual([{ timeZone: 'Asia/Tokyo' }]);
      expect(text('notifications-zone')).toContain('Asia/Tokyo');
      expect(screen.queryByTestId('notifications-use-zone')).toBeNull();
    });

    it(`${locale}: tells a refused zone in plain words`, async () => {
      await mount(locale, {}, { phone: 'Asia/Tokyo', refuse: true });
      await press('notifications-use-zone');
      expect(text('notifications-error')).toBe(COPY[locale]['notifications.quiet.zoneRefused']);
      expect(text('notifications-zone')).toContain('America/New_York');
    });
  }

  it('has no button when the zones match, or while the zone is not shown', async () => {
    await mount('en');
    expect(screen.queryByTestId('notifications-use-zone')).toBeNull();
    cleanup();
    await mount('en', { quietHours: null }, { phone: 'Asia/Tokyo' });
    expect(screen.queryByTestId('notifications-use-zone')).toBeNull();
  });

  it('is busy while the zone saves', async () => {
    const m = await mount('en', {}, { phone: 'Asia/Tokyo', hang: true });
    await press('notifications-use-zone');
    await press('notifications-use-zone');
    expect(screen.getByTestId('notifications-use-zone').getAttribute('aria-disabled')).toBe('true');
    expect(m.sent).toHaveLength(1);
    expect(m.model.store.get().busy).toEqual(['zone']);
  });
});

describe('the row on the Settings page (T-1844, T-1946)', () => {
  it('is there and opens the screen', async () => {
    const router = memoryRouter('/settings');
    const none = async () => Promise.reject(new Error('not read'));
    const model = createSettingsModel({ preferences: { get: none }, displayName: { get: none }, recipientProfile: { get: none }, qualification: { mine: none }, referral: { mine: none }, signInMethods: { list: none }, capabilities: none });
    render(
      <SharedAppearanceProvider value={createSharedAppearance()}>
        <RouterProvider value={router}>
          <SettingsView model={model} />
        </RouterProvider>
      </SharedAppearanceProvider>,
    );
    await act(async () => undefined);
    expect(screen.getByTestId('home-notifications').textContent).toContain(COPY.en['notifications.title']);
    await press('home-notifications');
    expect(router.current()).toBe('/settings/notifications');
  });
});

describe('Notifications in the app\u2019s look (T-1954)', () => {
  it('each part is named by a heading over its card', async () => {
    await mount('en');
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual([COPY.en['notifications.title'], COPY.en['notifications.language.title'], COPY.en['notifications.receive.title']]);
  });
});
