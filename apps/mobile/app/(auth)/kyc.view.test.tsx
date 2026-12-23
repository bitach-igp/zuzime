// @vitest-environment jsdom
// T-1957: every state of the identity check has a way out to Home, on the button and on the phone's back.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type * as ReactNative from 'react-native';
import type { KycApi, KycStatus } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createKycModel } from './kyc.model.ts';
import { KycView } from './kyc.tsx';

const phone = vi.hoisted(() => ({ listeners: [] as (() => boolean)[] }));
vi.mock('react-native', async (orig) => ({
  ...(await orig<typeof ReactNative>()),
  // A phone: the browser this runs on has no back button of its own.
  Platform: { ...(await orig<typeof ReactNative>()).Platform, OS: 'android' },
  BackHandler: { addEventListener: (_: string, l: () => boolean) => (phone.listeners.push(l), { remove: () => void phone.listeners.splice(phone.listeners.indexOf(l), 1) }) },
}));
afterEach(() => {
  cleanup();
  phone.listeners.length = 0;
});

const HOME = '/(tabs)/home';
const current = (status: 'pending' | 'approved' | 'rejected' | 'review') => ({ sessionId: 'kyc_1', tier: 'T2' as const, status, reasons: [], startedAt: '2026-11-01T09:00:00Z', expiresAt: '2026-11-08T09:00:00Z' });
const forever = <T,>() => new Promise<T>(() => undefined);

function mount(locale: Locale, status: () => Promise<KycStatus>, start: KycApi['start'] = forever) {
  const starts: string[] = [];
  const router = memoryRouter('/(tabs)/home');
  router.push('/kyc');
  const model = createKycModel({ kyc: { status, start: (t, k) => (starts.push(k), start(t, k)) }, router, newKey: () => 'key-1' });
  const view = render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <KycView model={model} />
      </RouterProvider>
    </LocaleProvider>,
  );
  return { router, model, starts, view };
}
const press = async (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));

const STATES: [string, () => Promise<KycStatus>, 'kyc-leave' | 'flow-done', string | undefined][] = [
  ['loading', forever, 'kyc-leave', undefined],
  ['not started', async () => ({ status: 'none' }), 'kyc-leave', 'kyc-start'],
  ['waiting', async () => ({ status: 'pending', current: current('pending') }), 'flow-done', 'kyc-refresh'],
  ['in review', async () => ({ status: 'review', current: current('review') }), 'flow-done', 'kyc-refresh'],
  ['rejected', async () => ({ status: 'rejected', current: current('rejected') }), 'kyc-leave', 'kyc-retry'],
  ['could not load', async () => Promise.reject(new Error('offline')), 'kyc-leave', undefined],
];

describe.each(['en', 'he'] as const)('the identity check has a way out (T-1957, %s)', (locale) => {
  it.each(STATES)('%s', async (name, status, leave, other) => {
    for (const way of ['button', 'phone'] as const) {
      const t = mount(locale, status);
      await act(async () => undefined);
      expect(screen.getByTestId(leave).textContent).toBe(COPY[locale][leave === 'flow-done' ? 'common.done' : 'common.notNow']);
      expect((screen.getByTestId(leave) as HTMLButtonElement).disabled).toBeFalsy();
      if (other) expect(screen.getByTestId(other)).toBeTruthy();
      if (name === 'could not load') expect(screen.getByText(COPY[locale]['common.retry'])).toBeTruthy();
      if (way === 'button') await press(leave);
      else await act(async () => void [...phone.listeners].reverse().some((l) => l()));
      expect(t.router.history, way).toEqual([HOME]);
      expect(t.starts).toEqual([]);
      cleanup();
      phone.listeners.length = 0;
    }
  });

  it('says what the check is once (T-1949)', async () => {
    mount(locale, async () => ({ status: 'none' }));
    await act(async () => undefined);
    expect(screen.getAllByText(COPY[locale]['kyc.subtitle'])).toHaveLength(1);
  });

  it('a failed start and a failed "Check again" keep the way out, and it stays on while a call runs', async () => {
    const t = mount(locale, async () => ({ status: 'none' }), async () => Promise.reject(new Error('boom')));
    await act(async () => undefined);
    await press('kyc-start');
    expect(screen.getByTestId('kyc-leave')).toBeTruthy();
    cleanup();
    let n = 0;
    mount(locale, async () => (n++ ? Promise.reject(new Error('offline')) : { status: 'pending', current: current('pending') }));
    await act(async () => undefined);
    await press('kyc-refresh');
    expect(screen.getByTestId('flow-done')).toBeTruthy();
    cleanup();
    const busy = mount(locale, async () => ({ status: 'none' }));
    await act(async () => undefined);
    await press('kyc-start');
    await press('kyc-leave');
    expect(busy.router.history).toEqual([HOME]);
    expect(t.starts).toEqual(['key-1']);
  });

  it('approved goes on to the card leaving nothing behind; if the screen shows, it offers the card and Done', async () => {
    const approved = async (): Promise<KycStatus> => ({ status: 'approved', approvedTier: 'T2', current: current('approved') });
    const t = mount(locale, approved);
    await act(async () => undefined);
    expect(t.router.history).toEqual(['/card']);
    expect(screen.getByTestId('kyc-continue')).toBeTruthy();
    await press('flow-done');
    expect(t.router.history).toEqual([HOME]);
    await press('kyc-continue');
    expect(t.router.history).toEqual(['/card']);
  });

  it('an answer that arrives after the member left moves them nowhere', async () => {
    let answer: (s: KycStatus) => void = () => undefined;
    const t = mount(locale, () => new Promise<KycStatus>((r) => (answer = r)));
    await act(async () => undefined);
    await press('kyc-leave');
    t.view.unmount();
    await act(async () => answer({ status: 'approved', approvedTier: 'T2', current: current('approved') }));
    expect(t.router.history).toEqual([HOME]);
  });
});

describe('a refusal with no reason given (T-1949)', () => {
  it('draws no empty card under the banner', async () => {
    mount('en', async () => ({ status: 'rejected', current: current('rejected') }));
    await act(async () => undefined);
    const banner = screen.getByTestId('kyc-rejected');
    expect(banner.nextElementSibling).toBeNull();
  });
});
