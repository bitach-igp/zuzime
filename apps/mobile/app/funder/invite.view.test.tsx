// @vitest-environment jsdom
// T-1958: an invite that was sent has Done to the family screen, the form is empty and Send is gone until something is typed again.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import type { FunderApi, FunderInvite } from '../../src/api.ts';
import { FlowEndContext, type FlowEnd } from '../../src/flow-end.ts';
import { LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { createStore } from '../../src/model.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createFunderInviteModel } from './invite.model.ts';
import { FunderInviteView } from './invite.tsx';

// The phone's own back, which react-native-web does not have. The platform is the web's until a test says otherwise.
const phone = vi.hoisted(() => ({ os: 'web', listeners: [] as (() => boolean | null | undefined)[] }));
vi.mock('react-native', async (orig) => {
  const real = await orig<typeof ReactNative>();
  return {
    ...real,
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
  phone.listeners.length = 0;
});

const FAMILY = '/funder/family';
const tap = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
const type = (id: string, value: string) => act(async () => void fireEvent.change(screen.getByTestId(id), { target: { value } }));

async function open(invited: string[], locale: Locale = 'en', fails = false) {
  const router = memoryRouter('/funder/plans');
  router.push('/funder/invite');
  const end = createStore<FlowEnd | undefined>(undefined);
  const funder = {
    invite: async (_: unknown, key: string) => {
      invited.push(key);
      if (fails) throw new Error('down');
      return {} as FunderInvite;
    },
    invites: async () => ({ items: [] }),
  } as unknown as FunderApi;
  const model = createFunderInviteModel({ funder, newKey: () => 'key-00000001' }, 'club');
  const view = render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <FlowEndContext.Provider value={end}>
          <FunderInviteView model={model} />
        </FlowEndContext.Provider>
      </RouterProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { router, end, view };
}
async function send() {
  await type('funder-invite-name', 'Dana');
  await type('funder-invite-phone', '+972501234567');
  await tap('funder-invite-send');
}
const value = (id: string) => (screen.getByTestId(id) as HTMLInputElement).value;

describe('the end of a funder invite (T-1958)', () => {
  it.each(['en', 'he'] as const)('Done to the family screen, the form empty and no Send (%s)', async (locale) => {
    const invited: string[] = [];
    const it = await open(invited, locale);
    await send();
    expect(screen.getByTestId('flow-done').textContent).toBe(t('common.done', locale));
    expect(screen.queryByTestId('funder-invite-send')).toBeNull();
    expect(value('funder-invite-name')).toBe('');
    expect(value('funder-invite-phone')).toBe('+972');
    expect(it.end.get()).toEqual({ href: FAMILY, blocked: false });
    await tap('flow-done');
    expect(it.router.history).toEqual([FAMILY]);
    expect(invited).toHaveLength(1);
  });

  it("the phone's back goes where Done does, and coming back sends nothing", async () => {
    phone.os = 'android';
    const invited: string[] = [];
    const first = await open(invited);
    await send();
    expect(await pressPhoneBack()).toBe(true);
    expect(first.router.history).toEqual([FAMILY]);
    first.view.unmount();
    await open(invited);
    expect(value('funder-invite-name')).toBe('');
    await tap('funder-invite-send');
    expect(invited).toHaveLength(1);
  });

  it('typing again brings Send back, with ordinary back', async () => {
    const it = await open([]);
    await send();
    await type('funder-invite-name', 'N');
    expect(screen.getByTestId('funder-invite-send')).toBeTruthy();
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(it.end.get()).toBeUndefined();
  });

  it('a send that failed stays, with its form and ordinary back', async () => {
    phone.os = 'android';
    const it = await open([], 'en', true);
    await send();
    expect(screen.getByTestId('funder-invite-error')).toBeTruthy();
    expect(value('funder-invite-name')).toBe('Dana');
    expect(screen.queryByTestId('flow-done')).toBeNull();
    expect(it.end.get()).toBeUndefined();
    expect(await pressPhoneBack()).toBe(false);
  });
});
