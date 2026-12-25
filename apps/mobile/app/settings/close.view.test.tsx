// @vitest-environment jsdom
// T-1958 (REQ-WAL-005): a closed account has Done to Home; while refunding or blocked the screen keeps Check or the pay-out button and
// ordinary back.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import type { Closure } from '../../src/api.ts';
import { FlowEndContext, type FlowEnd } from '../../src/flow-end.ts';
import { LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { createStore } from '../../src/model.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createCloseModel } from './close.model.ts';
import { CloseView } from './close.tsx';

// The phone's own back, which react-native-web does not have. The platform is the web's until a test says otherwise.
const phone = vi.hoisted(() => ({ os: 'web', fontScale: 1, listeners: [] as (() => boolean | null | undefined)[] }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  return {
    ...real,
    useWindowDimensions: () => ({ width: 320, height: 640, scale: 2, fontScale: phone.fontScale }),
    Platform: {
      ...real.Platform,
      get OS() {
        return phone.os;
      },
    },
    BackHandler: {
      addEventListener: (_: string, l: () => boolean) => {
        phone.listeners.push(l);
        return { remove: () => void phone.listeners.splice(phone.listeners.indexOf(l), 1) };
      },
    },
  };
});
const pressPhoneBack = async () => {
  let taken = false;
  await act(async () => void (taken = [...phone.listeners].reverse().some((l) => l() === true)));
  return taken;
};

afterEach(() => {
  cleanup();
  phone.os = 'web';
  phone.fontScale = 1;
  phone.listeners.length = 0;
});

const HOME = '/(tabs)/home';
const closure = (over: Partial<Closure> = {}): Closure => ({ state: 'open', balances: [{ currency: 'ILS', available: { minor: '0', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' } }], refunds: [], ...over }) as Closure;
const closed = closure({ state: 'closed' });

async function open(current: Closure | 'waits' | 'down', locale: Locale = 'en', closes: string[] = []) {
  const router = memoryRouter(HOME);
  router.push('/settings/close');
  const end = createStore<FlowEnd | undefined>(undefined);
  const get = async () => {
    if (current === 'waits') return new Promise<Closure>(() => undefined);
    if (current === 'down') throw new Error('down');
    return current;
  };
  const model = createCloseModel({ closure: { get, close: async (key) => (closes.push(key), closed) }, status: { get: async () => ({ capabilities: { payouts: 'ok' } }) as never }, newKey: () => 'key-00000001' });
  const view = render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <FlowEndContext.Provider value={end}>
          <CloseView model={model} />
        </FlowEndContext.Provider>
      </RouterProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { router, end, view, model };
}
const tap = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));

describe('closing the account (T-1958)', () => {
  it.each(['en', 'he'] as const)('closed: Done to Home, with nothing behind (%s)', async (locale) => {
    const closes: string[] = [];
    const first = await open(closure(), locale, closes);
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(first.end.get()).toBeUndefined();
    await tap('close-confirm');
    expect(screen.getByTestId('flow-done').textContent).toBe(t('common.done', locale));
    expect(screen.queryByTestId('close-confirm')).toBeNull();
    expect(first.end.get()).toEqual({ href: HOME, blocked: false });
    await tap('flow-done');
    expect(first.router.history).toEqual([HOME]);
    first.view.unmount();
    const again = await open(closed, locale, closes);
    expect(screen.queryByTestId('close-confirm')).toBeNull();
    expect(again.end.get()).toEqual({ href: HOME, blocked: false });
    expect(closes).toHaveLength(1);
  });

  it("closed: the phone's back goes where Done does", async () => {
    phone.os = 'android';
    const it = await open(closed);
    expect(await pressPhoneBack()).toBe(true);
    expect(it.router.history).toEqual([HOME]);
  });

  it.each([
    ['refunding', closure({ state: 'refunding' }), 'close-check'],
    ['blocked with a pay-out', closure({ state: 'blocked', blockedReason: 'NO_REFUND_SOURCE', balances: [{ currency: 'ILS', available: { minor: '100', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' } }] }), 'close-payout'],
    ['blocked', closure({ state: 'blocked', blockedReason: 'OVERDRAWN' }), 'screen-close'],
    ['loading', 'waits', 'screen-close'],
    ['not loaded', 'down', 'close-error'],
  ] as const)('%s: no Done, and ordinary back', async (_name, current, has) => {
    phone.os = 'android';
    const it = await open(current);
    expect(screen.getByTestId(has)).toBeTruthy();
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(it.end.get()).toBeUndefined();
    expect(await pressPhoneBack()).toBe(false);
    it.router.back();
    expect(it.router.history).toEqual([HOME]);
  });
});

describe('the last admin of an institution (T-2120)', () => {
  it.each(['en', 'he'] as const)('says to name another admin first, with nothing to press (%s)', async (locale) => {
    await open(closure({ state: 'blocked', blockedReason: 'LAST_INSTITUTION_ADMIN' }), locale);
    expect(screen.getByTestId('screen-close').textContent).toContain(t('close.blocked.LAST_INSTITUTION_ADMIN', locale));
    expect(screen.queryByTestId('close-confirm')).toBeNull();
    expect(screen.queryByTestId('close-refund')).toBeNull();
  });
});

describe('Close account in the app\u2019s look (T-1954)', () => {
  it('with large text a long amount gets smaller, so no number is broken, and what each line says is unchanged', async () => {
    const big = { minor: '9999999999', currency: 'ILS' as const };
    const rich = closure({ balances: [{ currency: 'ILS', available: big, holds: { minor: '0', currency: 'ILS' } }] });
    const lines = ['close-balance-ILS', 'close-plan-ILS'];
    const size = (id: string) => parseFloat(getComputedStyle(screen.getByTestId(id)).fontSize);
    await open(rich);
    const usual = lines.map((id) => [size(id), screen.getByTestId(id).textContent]);
    cleanup();
    phone.fontScale = 2;
    await open(rich);
    for (const [i, id] of lines.entries()) {
      expect(size(id), id).toBeLessThan(usual[i]![0] as number);
      expect(screen.getByTestId(id).textContent, id).toBe(usual[i]![1]);
    }
  });
});

// The widest a figure and a sign are drawn, as a share of the font size (fit-text.ts).
const EM = (text: string): number => [...text].reduce((sum, ch) => sum + (ch === '₪' ? 0.98 : ch === ',' || ch === '.' ? 0.32 : 0.67), 0);

describe('a long amount at 320 wide and doubled text (T-1954)', () => {
  const big = { minor: '9999999999', currency: 'ILS' as const };
  const number = '99,999,999.99';
  const rich = closure({ balances: [{ currency: 'ILS', available: big, holds: { minor: '0', currency: 'ILS' } }] });
  const refunding = closure({ state: 'refunding', refunds: [{ id: 'r1', state: 'pending', amount: big }] } as Partial<Closure>);
  // Less the gutters and the button's own sides; for the banner less the card's sides, its icon tile and the gap too.
  const places = [
    ['the button', rich, 'close-refund', 240],
    ['the banner', refunding, 'close-refunding', 204],
  ] as const;
  const words = (id: string): HTMLElement => Array.from(screen.getByTestId(id).querySelectorAll<HTMLElement>('[dir]')).find((el) => el.textContent!.includes(number))!;

  it.each(places.flatMap((p) => (['en', 'he'] as const).map((l) => [...p, l] as const)))('%s: the amount fits one line and is never broken (%#)', async (_name, current, id, room, locale) => {
    await open(current, locale);
    const usual = [parseFloat(getComputedStyle(words(id)).fontSize), words(id).textContent];
    cleanup();
    phone.fontScale = 2;
    await open(current, locale);
    const el = words(id);
    const size = parseFloat(getComputedStyle(el).fontSize);
    // In Hebrew the sign stands after a space, so it is a word of its own.
    expect(size * 2 * EM(locale === 'he' ? number : `₪${number}`)).toBeLessThanOrEqual(room);
    // Never under the usual size on the screen.
    expect(size * 2).toBeGreaterThanOrEqual(usual[0] as number);
    expect(el.textContent).toBe(usual[1]);
    expect(getComputedStyle(el).overflowWrap).toBe('normal');
    // In a browser a word wider than its line is seen only where the text has the line's width; a banner's text has it already.
    if (id === 'close-refund') for (const box of [el, el.parentElement!]) expect(getComputedStyle(box).alignSelf).toBe('stretch');
  });
});
