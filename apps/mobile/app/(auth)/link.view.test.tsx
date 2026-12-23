// @vitest-environment jsdom
// T-1373 TST-WAL-015, TST-INS-030 at the screen, in English and Hebrew: both sentences render as text (a name with markup shows
// literally), Accept calls accept once, and no amount, account or card text appears.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FunderApi, FundingLinkApi, InvitesApi } from '../../src/api.ts';
import { COPY, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createInviteModel } from './invite.model.ts';
import { InviteView } from './invite.tsx';
import { createJoinModel } from './join.model.ts';
import { JoinView } from './join.tsx';
import { createLinkModel } from './link.model.ts';
import { LinkView } from './link.tsx';

afterEach(cleanup);
type Preview = Awaited<ReturnType<FundingLinkApi['preview']>>;
const settle = () => act(async () => undefined);

function mount(locale: Locale, preview: Preview, opts: { acceptFails?: Error } = {}) {
  const calls: string[] = [];
  const api: Pick<FundingLinkApi, 'preview' | 'accept'> = {
    async preview() {
      return preview;
    },
    async accept(_t, key) {
      calls.push(`accept:${key}`);
      if (opts.acceptFails) throw opts.acceptFails;
      return {} as Awaited<ReturnType<FundingLinkApi['accept']>>;
    },
  };
  const router = memoryRouter('/(auth)/link');
  const model = createLinkModel({ api, router, token: 'tok-1234567890abcdef', signedIn: () => true, newKey: () => 'key-0123456789' });
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <LinkView model={model} />
      </RouterProvider>
    </LocaleProvider>,
  );
  return { calls, router };
}
const from = (over: Partial<Preview>): Preview => ({ kind: 'from_funder', status: 'open', expiresAt: '2026-12-20T00:00:00Z', ...over });

describe('LinkView', () => {
  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: a funder's link renders its sentence as text, with a markup name shown literally, and Accept is one call`, async () => {
      const { calls, router } = mount(locale, from({ funderName: '<b>Ben</b>' }));
      await settle();
      expect(screen.getByTestId('link-sentence').textContent).toBe(t('link.fromFunder', locale, { funder: '<b>Ben</b>' }));
      expect(document.querySelector('b')).toBeNull();
      fireEvent.click(screen.getByTestId('link-accept'));
      await settle();
      expect(calls).toEqual(['accept:key-0123456789']);
      expect(router.current()).toBe('/settings/funding-links');
    });

    it(`${locale}: an institution's link renders the member and institution names`, async () => {
      mount(locale, from({ kind: 'from_institution', institutionName: 'Yeshiva <i>Or</i>', memberName: 'Dana E.' }));
      await settle();
      expect(screen.getByTestId('link-sentence').textContent).toBe(t('link.fromInstitution', locale, { member: 'Dana E.', institution: 'Yeshiva <i>Or</i>' }));
      expect(document.querySelector('i')).toBeNull();
    });

    it(`${locale}: no amount, account or card text appears, and no copy key leaks`, async () => {
      mount(locale, from({ funderName: 'Ben E.' }));
      await settle();
      expect(document.body.textContent).not.toMatch(/[$₪€]\s?\d|\d\s?[$₪€]/);
      expect(document.body.textContent).not.toMatch(/\blink\.[a-z]/);
    });
  }

  for (const locale of ['en', 'he'] as const) {
    for (const kind of ['from_funder', 'from_institution'] as const) {
      it(`${locale}: own after a ${kind} preview shows its own line`, async () => {
        mount(locale, from({ kind, funderName: 'Ben', institutionName: 'Yeshiva', memberName: 'Dana' }), { acceptFails: Object.assign(new Error('x'), { code: 'VALIDATION_FAILED', status: 422 }) });
        await settle();
        fireEvent.click(screen.getByTestId('link-accept'));
        await settle();
        const key = kind === 'from_funder' ? 'link.own.funder' : 'link.own.institution';
        expect(screen.getByTestId('screen-link-own').textContent).toContain(COPY[locale][key]);
        expect(document.body.textContent).not.toMatch(/\blink\.[a-z]/);
      });
    }

    for (const funderName of [undefined, '', '   ']) {
      it(`${locale}: a funder's link with ${JSON.stringify(funderName)} as a name starts with the neutral Someone`, async () => {
        mount(locale, from(funderName === undefined ? {} : { funderName }));
        await settle();
        const text = screen.getByTestId('link-sentence').textContent ?? '';
        expect(text).toBe(t('link.fromFunder', locale, { funder: COPY[locale]['link.someone'] }));
        expect(text.startsWith(' ')).toBe(false);
      });
    }
  }

  it('a link needing verification shows the verify sentence and a button to /kyc, and no Accept', async () => {
    const { router } = mount('en', from({ kind: 'from_institution', institutionName: 'Yeshiva', memberName: 'Dana E.', needsVerification: true }));
    await settle();
    expect(screen.getByText(COPY.en['link.verify'])).toBeTruthy();
    expect(screen.queryByTestId('link-accept')).toBeNull();
    fireEvent.click(screen.getByTestId('link-verify'));
    expect(router.current()).toBe('/kyc');
  });
});

// T-1949: a member can stand on these three screens with no control that leads away. Each such state now offers "Not now".
describe.each(['en', 'he'] as const)('invitations have a way out that changes nothing (T-1949, %s)', (locale) => {
  const HOME = '/(tabs)/home';
  const never = <T,>() => new Promise<T>(() => undefined);
  const offline = <T,>() => Promise.reject<T>(new TypeError('offline'));
  type Read = <T>(open: T) => Promise<T>;
  const loading: Read = () => never();
  const failed: Read = () => offline();
  const opened: Read = async (value) => value;
  type Screen = 'invite' | 'join' | 'link';

  function build(name: Screen, read: Read, signedIn: boolean, accept: () => Promise<never>) {
    const writes: string[] = [];
    const router = memoryRouter(HOME);
    router.push(`/(auth)/${name}`);
    const taken = () => (writes.push(name), accept());
    const token = 'tok-1234567890abcdef';
    const view =
      name === 'invite' ? (
        <InviteView model={createInviteModel({ api: { preview: () => read({ status: 'open', institutionName: 'Yeshiva', memberName: 'Dana' }), accept: taken } as unknown as InvitesApi, router, token, signedIn: () => signedIn })} />
      ) : name === 'join' ? (
        <JoinView model={createJoinModel({ api: { joinPreview: () => read({ status: 'open', funderName: 'Ben', planName: 'Plan', price: { minor: '100', currency: 'USD' }, termMonths: 12 }), joinAccept: taken } as unknown as FunderApi, router, token, signedIn: () => signedIn })} />
      ) : (
        <LinkView model={createLinkModel({ api: { preview: () => read(from({ funderName: 'Ben' })), accept: taken } as unknown as FundingLinkApi, router, token, signedIn: () => signedIn, newKey: () => 'key-0123456789' })} />
      );
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>{view}</RouterProvider>
      </LocaleProvider>,
    );
    return { router, writes };
  }

  it.each([
    ['invite', 'loading', loading, true],
    ['invite', 'error', failed, true],
    ['invite', 'open', opened, true],
    ['invite', 'open, signed out', opened, false],
    ['join', 'loading', loading, true],
    ['join', 'error', failed, true],
    ['join', 'open', opened, true],
    ['join', 'sign-in asked, signed out', opened, false],
    ['link', 'loading', loading, true],
    ['link', 'error', failed, true],
    ['link', 'open', opened, true],
    ['link', 'sign-in asked, signed out', opened, false],
  ] as const)('%s, %s: "Not now" goes Home, leaves nothing behind and writes nothing', async (name, _state, read, signedIn) => {
    const { router, writes } = build(name, read, signedIn, never);
    await settle();
    const leave = screen.getByTestId(`${name}-leave`);
    expect(leave.textContent).toBe(COPY[locale]['common.notNow']);
    fireEvent.click(leave);
    expect(router.history).toEqual([HOME]);
    expect(writes).toEqual([]);
  });

  it.each(['invite', 'join', 'link'] as const)('%s: while the acceptance is out it waits, for 30 seconds at most', async (name) => {
    vi.useFakeTimers();
    try {
      const { writes } = build(name, opened, true, never);
      await settle();
      fireEvent.click(screen.getByTestId(`${name}-accept`));
      await settle();
      expect(writes).toEqual([name]);
      expect(screen.getByTestId(`${name}-leave`).getAttribute('aria-disabled')).toBe('true');
      await act(async () => void vi.advanceTimersByTime(30_000));
      expect(screen.getByTestId(`${name}-leave`).getAttribute('aria-disabled')).not.toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('an answer that comes after "Not now" (T-1949)', () => {
  const token = 'tok-1234567890abcdef';
  it.each((['invite', 'join', 'link'] as const).flatMap((name) => [{ name, by: 'Not now' }, { name, by: 'the screen going away' }, { name, by: 'another link opened in its place' }]))('$name, left by $by: moves nobody', async ({ name, by }) => {
    vi.useFakeTimers();
    try {
      let answer!: () => void;
      const accept = () => new Promise<never>((done) => (answer = () => done({} as never)));
      const router = memoryRouter('/(tabs)/home');
      router.push(`/(auth)/${name}`);
      const signedIn = () => true;
      const view = () =>
        name === 'invite' ? (
          <InviteView model={createInviteModel({ api: { preview: async () => ({ status: 'open', institutionName: 'Y', memberName: 'D' }), accept } as unknown as InvitesApi, router, token, signedIn })} />
        ) : name === 'join' ? (
          <JoinView model={createJoinModel({ api: { joinPreview: async () => ({ status: 'open', funderName: 'B', planName: 'P', price: { minor: '100', currency: 'USD' }, termMonths: 12 }), joinAccept: accept } as unknown as FunderApi, router, token, signedIn })} />
        ) : (
          <LinkView model={createLinkModel({ api: { preview: async () => from({ funderName: 'Ben' }), accept } as unknown as FundingLinkApi, router, token, signedIn, newKey: () => 'key-0123456789' })} />
        );
      const tree = () => (
        <LocaleProvider value="en">
          <RouterProvider value={router}>{view()}</RouterProvider>
        </LocaleProvider>
      );
      const page = render(tree());
      await act(async () => undefined);
      await act(async () => void fireEvent.click(screen.getByTestId(`${name}-accept`)));
      await act(async () => void vi.advanceTimersByTime(30_000));
      if (by === 'Not now') await act(async () => void fireEvent.click(screen.getByTestId(`${name}-leave`)));
      else if (by === 'the screen going away') page.unmount();
      else page.rerender(tree());
      const before = [...router.history];
      await act(async () => answer());
      expect(router.history).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a link that needs verification or is off (T-1949)', () => {
  it('the verify state offers "Not now" as well', async () => {
    const { router } = mount('en', from({ kind: 'from_institution', institutionName: 'Yeshiva', memberName: 'Dana E.', needsVerification: true }));
    await settle();
    fireEvent.click(screen.getByTestId('link-leave'));
    expect(router.current()).toBe('/(tabs)/home');
  });

  it('a funder invite while membership billing is off has a way out', async () => {
    const router = memoryRouter('/(auth)/join');
    render(
      <LocaleProvider value="en">
        <RouterProvider value={router}>
          <JoinView model={createJoinModel({ api: {} as FunderApi, router, token: 'tok-1234567890abcdef', signedIn: () => true, capabilities: async () => ({ features: {} }) })} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await settle();
    expect(screen.getByTestId('screen-join-off')).toBeTruthy();
    fireEvent.click(screen.getByTestId('join-leave'));
    expect(router.current()).toBe('/(tabs)/home');
  });
});
