// @vitest-environment jsdom
// T-1105 review round 1: the confirm sheet shows the context problem next to the field the API named, the statement's included.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as ReactNative from 'react-native';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '@zuz/sdk';
import type { PayApi, PerDiemApi, PerDiemSendApi } from '../../src/api.ts';
import { mobileTheme } from '@zuz/tokens';
import { amountSize } from '../../src/components/AmountEntry.tsx';
import { createOpenSends } from '../../src/open-send.ts';
import { createPerDiemSends, type PerDiemSends, type WebLocks } from '../../src/per-diem-send.ts';
import { createUnansweredAsks } from '../../src/unanswered-asks.ts';
import { memorySession } from '../../src/session.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { PasskeyCancelled } from '../../src/passkeys.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { ConfirmView } from './confirm.tsx';
import { InboxView } from './inbox.tsx';
import { PASSKEY_WAIT_MS } from './index.tsx';
import { createPayModel, createWhoHandoff, formatMoney, QUALIFICATION_BASES } from './pay.model.ts';
import { QrView } from './qr.tsx';
import { RecipientView } from './recipient.tsx';
import { SplitView } from './split.tsx';
import { WhoView } from './who.tsx';

// The real window of the test browser, unless one test says otherwise (T-1952).
vi.mock('react-native', async (original) => {
  const rn = await original<typeof ReactNative>();
  return { ...rn, useWindowDimensions: vi.fn(rn.useWindowDimensions) };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const BOB = '22222222-2222-7222-8222-222222222222';

function mount(field: string) {
  const unused = async () => {
    throw new Error('not used');
  };
  const api: PayApi = {
    organizations: async () => ({ items: [] }),
    listAccounts: async () => ({ items: [{ id: 'a', currency: 'ILS', settled: { minor: '20000', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' }, available: { minor: '20000', currency: 'ILS' } }] }),
    listRequests: async () => ({ items: [] }),
    resolveRecipient: async () => ({ partyId: BOB, canReceive: true }),
    preview: async (i) => ({ amount: i.amount, received: i.amount }),
    send: async () => {
      throw new ApiError(422, { type: 'about:blank', title: 'VALIDATION_FAILED', status: 422, code: 'VALIDATION_FAILED', field });
    },
    cancelTransfer: unused,
    createRequest: unused,
    createSplit: unused,
    payRequest: unused,
    declineRequest: unused,
    cancelRequest: unused,
  };
  const model = createPayModel({ pay: api, router: memoryRouter('/pay'), newKey: () => 'k-1', now: () => new Date(), me: '11111111-1111-7111-8111-111111111111', capabilities: async () => ({ features: { 'phase1.recipientContext': true } }) }, { recipient: BOB, amountText: '50', currency: 'ILS' });
  render(
    <LocaleProvider value="en">
      <ConfirmView model={model} />
    </LocaleProvider>,
  );
}

describe('ConfirmView context step', () => {
  it('shows the statement problem under the statement field when the API names it', async () => {
    mount('recipientContext.israelConnection');
    await act(async () => undefined);
    fireEvent.click(screen.getByTestId('context-category-other'));
    await act(async () => void fireEvent.click(screen.getByTestId('confirm-send')));
    expect(screen.getByText('Use up to 280 characters on one line.')).toBeTruthy();
    expect(screen.queryByText('Choose one.')).toBeNull();
  });

  it('shows the category problem when the API says a context is required', async () => {
    mount('recipientContext');
    await act(async () => undefined);
    await act(async () => void fireEvent.click(screen.getByTestId('confirm-send')));
    expect(screen.getByText('Choose one.')).toBeTruthy();
  });
});

// T-1186: steps 4 and 5 on the `who` screen and the confirm sheet's summary, rendered in English and Hebrew.
const ME = '11111111-1111-7111-8111-111111111111';
const ORG_A = '44444444-4444-7444-8444-444444444444';
const ORG_B = '55555555-5555-7555-8555-555555555555';
const wizard = async () => ({ features: { 'phase1.sendWizard': true, 'phase1.recipientContext': true } });

function wizardMount(locale: Locale, orgs: () => Promise<{ items: { id: string; name: string }[] }>, sent: { body?: unknown; key?: string }[] = [], view: 'who' | 'confirm' = 'who', handoff = createWhoHandoff()) {
  const unused = async () => {
    throw new Error('not used');
  };
  const api: PayApi = {
    organizations: orgs,
    listAccounts: async () => ({ items: [{ id: 'a', currency: 'ILS', settled: { minor: '20000', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' }, available: { minor: '20000', currency: 'ILS' } }] }),
    listRequests: async () => ({ items: [] }),
    resolveRecipient: async () => ({ partyId: BOB, displayName: 'Bob E.', canReceive: true }),
    preview: async (i) => ({ amount: i.amount, received: i.amount }),
    send: async (input, key) => {
      sent.push({ body: input, key });
      return { id: 't-1', state: 'settled', amount: input.amount };
    },
    cancelTransfer: unused,
    createRequest: unused,
    createSplit: unused,
    payRequest: unused,
    declineRequest: unused,
    cancelRequest: unused,
  };
  const router = memoryRouter('/pay/who');
  const model = createPayModel({ pay: api, router, newKey: () => 'k-1', now: () => new Date(), me: ME, whoHandoff: handoff, capabilities: wizard, locale }, { recipient: BOB, ...(view === 'confirm' ? { amountText: '50', currency: 'ILS' as const } : {}) });
  render(<LocaleProvider value={locale}>{view === 'who' ? <WhoView model={model} /> : <ConfirmView model={model} />}</LocaleProvider>);
  return { model, router, handoff };
}
const nextDisabled = () => (screen.getByTestId('who-next') as HTMLButtonElement).disabled || screen.getByTestId('who-next').getAttribute('aria-disabled') === 'true';

describe.each(['en', 'he'] as const)('WhoView steps 4 and 5 (%s)', (locale) => {
  it('lists exactly the closed basis list with its copy, and says it is the sender\'s statement', async () => {
    wizardMount(locale, async () => ({ items: [{ id: ORG_A, name: 'Org A' }] }));
    await act(async () => undefined);
    const rows = QUALIFICATION_BASES.map((b) => (screen.getByTestId(`who-basis-${b}`).textContent ?? '').replace(/[›‹]$/, ''));
    expect(rows).toEqual(QUALIFICATION_BASES.map((b) => COPY[locale][`pay.basis.${b}`]));
    expect(screen.getByTestId('who-basis-statement').textContent).toBe(COPY[locale]['pay.basis.statement']);
  });

  it('shows the only organization, preselected, and still lets Next wait for the basis', async () => {
    wizardMount(locale, async () => ({ items: [{ id: ORG_A, name: 'Org A' }] }));
    await act(async () => undefined);
    expect(screen.getByTestId(`who-org-${ORG_A}`).textContent).toContain('Org A');
    expect(screen.getByTestId(`who-org-${ORG_A}`).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('who-org-unavailable')).toBeNull();
    expect(nextDisabled()).toBe(true);
  });

  it('with two organizations nothing is preselected until one is tapped', async () => {
    wizardMount(locale, async () => ({ items: [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }] }));
    await act(async () => undefined);
    expect(screen.getByTestId(`who-org-${ORG_A}`).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByTestId(`who-org-${ORG_B}`));
    expect(screen.getByTestId(`who-org-${ORG_B}`).getAttribute('aria-pressed')).toBe('true');
  });

  it('an empty list and a failed load each show a message and a Retry that asks again, never a dead end', async () => {
    for (const first of ['empty', 'failed'] as const) {
      let calls = 0;
      wizardMount(locale, async () => {
        calls += 1;
        if (calls === 1) {
          if (first === 'failed') throw Object.assign(new Error('FEATURE_OFF'), { code: 'FEATURE_OFF', status: 404 });
          return { items: [] };
        }
        return { items: [{ id: ORG_A, name: 'Org A' }] };
      });
      await act(async () => undefined);
      expect(screen.getByTestId('who-org-unavailable').textContent).toBe(COPY[locale][first === 'failed' ? 'pay.org.failed' : 'pay.org.empty']);
      expect(calls).toBe(1);
      await act(async () => void fireEvent.click(screen.getByTestId('who-org-retry')));
      expect(calls).toBe(2);
      expect(screen.queryByTestId('who-org-unavailable')).toBeNull();
      expect(screen.getByTestId(`who-org-${ORG_A}`).getAttribute('aria-pressed')).toBe('true');
      cleanup();
    }
  });

  it('the confirm sheet summarises the steps in one line and sends all five fields under its one key', async () => {
    const handoff = createWhoHandoff();
    const sent: { body?: unknown; key?: string }[] = [];
    const a = wizardMount(locale, async () => ({ items: [{ id: ORG_A, name: 'Org A' }] }), sent, 'who', handoff);
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('who-name'), { target: { value: 'Avi' } });
    fireEvent.click(screen.getByTestId('who-category-camper'));
    fireEvent.change(screen.getByTestId('who-connection'), { target: { value: 'Camp' } });
    fireEvent.click(screen.getByTestId('who-basis-volunteering'));
    expect(nextDisabled()).toBe(false);
    await act(async () => void fireEvent.click(screen.getByTestId('who-next')));
    expect(a.router.current()).toContain('/pay/amount');
    cleanup();
    wizardMount(locale, async () => ({ items: [{ id: ORG_A, name: 'Org A' }] }), sent, 'confirm', handoff);
    await act(async () => undefined);
    expect(screen.getByTestId('confirm-summary').textContent).toContain('Avi');
    expect(screen.getByTestId('confirm-summary').textContent).toContain('Org A');
    expect(screen.getByTestId('confirm-summary').textContent).toContain(COPY[locale]['pay.basis.volunteering']);
    expect(screen.queryByTestId('confirm-context')).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId('confirm-send')));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.key).toBe('k-1');
    expect((sent[0]!.body as { recipientContext: unknown }).recipientContext).toEqual({ recipientName: 'Avi', category: 'camper', israelConnection: 'Camp', qualificationBasis: 'volunteering', organizationId: ORG_A });
  });
});

// T-1957: every end of the sheet has its own way out, and a sheet with nothing to send offers no send.
describe.each(['en', 'he'] as const)('the ends of the sheet (%s)', (locale) => {
  async function sheet(answer: 'settled' | 'pending_hold' | 'refused' | 'cancelled-passkey', initial: Parameters<typeof createPayModel>[1] = { recipient: BOB, amountText: '50', currency: 'ILS' }) {
    const unused = async () => {
      throw new Error('not used');
    };
    const api: PayApi = {
      organizations: unused,
      listAccounts: async () => ({ items: [{ id: 'a', currency: 'ILS', settled: { minor: '20000', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' }, available: { minor: '20000', currency: 'ILS' } }] }),
      listRequests: async () => ({ items: [] }),
      resolveRecipient: async () => ({ partyId: BOB, canReceive: true }),
      preview: async (i) => ({ amount: i.amount, received: i.amount }),
      send: async (input) => {
        if (answer === 'cancelled-passkey') throw new PasskeyCancelled();
        if (answer === 'refused') throw new ApiError(422, { type: 'about:blank', title: 'LIMIT_EXCEEDED', status: 422, code: 'LIMIT_EXCEEDED' });
        return { id: 't-1', state: answer, amount: input.amount };
      },
      cancelTransfer: async () => ({ id: 't-1', state: 'cancelled', amount: { minor: '5000', currency: 'ILS' } }),
      createRequest: unused,
      createSplit: unused,
      payRequest: unused,
      declineRequest: unused,
      cancelRequest: unused,
    };
    const router = memoryRouter('/pay/amount');
    router.push('/pay/confirm');
    const model = createPayModel({ pay: api, router, newKey: () => 'k-1', now: () => new Date(), me: ME, locale }, initial);
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>
          <ConfirmView model={model} />
        </RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    return { router };
  }
  const press = async (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
  const done = () => screen.getByTestId('flow-done');

  it('sent: Done alone, to Home', async () => {
    const { router } = await sheet('settled');
    expect(screen.queryByTestId('flow-done')).toBeNull();
    await press('confirm-send');
    expect(done().textContent).toBe(COPY[locale]['common.done']);
    expect(screen.queryByTestId('confirm-send')).toBeNull();
    await press('flow-done');
    expect(router.history).toEqual(['/(tabs)/home']);
  });

  it('held: Done and Cancel; cancelled: Done', async () => {
    const { router } = await sheet('pending_hold');
    await press('confirm-send');
    expect(done()).toBeTruthy();
    await press('confirm-cancel-hold');
    expect(screen.queryByTestId('confirm-cancel-hold')).toBeNull();
    await press('flow-done');
    expect(router.history).toEqual(['/(tabs)/home']);
  });

  it('refused: stays, with Send and no Done', async () => {
    await sheet('refused');
    await press('confirm-send');
    expect(screen.getByTestId('confirm-send')).toBeTruthy();
    expect(screen.queryByTestId('flow-done')).toBeNull();
  });

  it('a cancelled passkey: says nothing was sent, and the sheet stays filled', async () => {
    await sheet('cancelled-passkey');
    await press('confirm-send');
    expect(screen.getByTestId('confirm-error').textContent).toBe(COPY[locale]['pay.send.notSent']);
    expect(screen.getByTestId('confirm-send').textContent).toContain('50');
    expect(screen.queryByTestId('flow-done')).toBeNull();
  });

  it('nothing to send: says so, offers no send, and Done leaves', async () => {
    const { router } = await sheet('settled', { recipient: BOB, currency: 'ILS' });
    expect(screen.queryByTestId('confirm-send')).toBeNull();
    expect(screen.getByTestId('confirm-nothing').textContent).toBe(COPY[locale]['pay.confirm.nothing']);
    await press('flow-done');
    expect(router.history).toEqual(['/(tabs)/home']);
  });
});

// T-1933: the per-diem source and what its bank answers, on the screens. The send service is the real one over a fake server.
const DIEM = '44444444-4444-7444-8444-444444444444';
const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;

function diemWorld(over: { list?: 'ok' | 'none' | 'off' | 'fails'; send?: object | 'lost' | 'waits'; get?: object; reach?: 'no' | 'down' | 'waits'; during?: () => void } = {}) {
  const world = { list: 'ok', send: { id: 's1', state: 'settled', amount: { minor: '5000', currency: 'USD' }, createdAt: '2026-12-23T00:00:00Z' } as object | string, get: {} as object, close: { closed: true } as object, ...over };
  const calls: string[] = [];
  const api = {
    list: async () => {
      if (world.list === 'off') throw new ApiError(404, { type: 'about:blank', title: 'FEATURE_OFF', status: 404, code: 'FEATURE_OFF' });
      if (world.list === 'fails') throw new Error('down');
      return { items: world.list === 'none' ? [] : [{ enrolmentId: DIEM, institutionId: 'i', institutionName: 'The School', hasCard: false }] };
    },
    resolveRecipient: async () => {
      if (world.reach === 'down') throw new Error('down');
      if (world.reach === 'waits') await new Promise(() => undefined);
      if (world.reach === 'no') throw new ApiError(404, { type: 'about:blank', title: 'NOT_FOUND', status: 404, code: 'NOT_FOUND' });
      return { partyId: BOB };
    },
    sends: async () => ({ items: [] }),
    send: async () => {
      calls.push('send');
      world.during?.();
      if (world.send instanceof Error) throw world.send;
      if (world.send === 'lost') throw new Error('lost');
      if (world.send === 'waits') await new Promise(() => undefined);
      return world.send;
    },
    getSend: async () => (calls.push('get'), world.get),
    cancelSend: async () => world.get,
    closeSendKey: async () => world.close,
  } as unknown as PerDiemApi & PerDiemSendApi;
  const items = new Map<string, string>();
  const store = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  /** A run of the app over the same device. */
  const run = (locks: 'one_screen' | WebLocks = 'one_screen') => {
    const session = memorySession('d');
    session.signIn({ accessToken: jwt(ME), refreshToken: 'r', accessExpiresAt: '2099-01-01T00:00:00Z' });
    return createPerDiemSends({ api, openSends: createOpenSends(store), session, locks });
  };
  return { world, calls, api, run, items };
}

const sendAt = (state: string, extra: object = {}) => ({ id: 's1', state, amount: { minor: '5000', currency: 'USD' }, createdAt: '2026-12-23T00:00:00Z', ...extra });

async function diemSheet(locale: Locale, over: Parameters<typeof diemWorld>[0] = {}, run?: { d: ReturnType<typeof diemWorld>; sends: PerDiemSends }) {
  const d = run?.d ?? diemWorld(over);
  const sends = run?.sends ?? d.run();
  const pay = { listAccounts: async () => ({ items: [] }), listRequests: async () => ({ items: [] }), resolveRecipient: async () => ({ partyId: BOB, displayName: 'Bob E.', canReceive: true }), preview: async () => Promise.reject(new Error('never asked')), send: async () => Promise.reject(new Error('never')) } as unknown as PayApi;
  const router = memoryRouter('/pay/confirm');
  const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(), me: ME, perDiem: { api: d.api, sends }, names: new Map() }, { recipient: BOB, amountText: '50', note: '<b>hi</b>', source: DIEM });
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>
        <ConfirmView model={model} />
      </RouterProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return { d, sends, model, router };
}
const press = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
const text = () => document.body.textContent ?? '';

describe.each(['en', 'he'] as const)('M15 from a per-diem (T-1933, %s)', (locale) => {
  const copy = COPY[locale];

  it('names the account, shows the note as text, and after the send offers Done, which closes the answer', async () => {
    const t = await diemSheet(locale);
    expect(screen.getByTestId('confirm-source').textContent).toContain('The School');
    expect(text()).toContain('<b>hi</b>');
    await press('confirm-send');
    expect(screen.queryByTestId('confirm-send')).toBeNull();
    expect(screen.getByTestId('diem-kept').textContent).toContain(copy['pay.perDiem.settledNoName'].split('{')[0]);
    expect(t.sends.refresh()).toMatchObject({ kept: { id: 1 } });
    await press('flow-done');
    expect(t.sends.refresh()).toEqual({ state: 'free' });
  });

  it('on its own answer there is one button, Done, which closes it and leaves for Home', async () => {
    const t = await diemSheet(locale);
    await press('confirm-send');
    expect(screen.queryByTestId('diem-dismiss')).toBeNull();
    await press('flow-done');
    expect(t.sends.refresh()).toEqual({ state: 'free' });
    expect(t.router.current()).toBe('/(tabs)/home');
  });

  it.each([
    ['pending', 'pay.perDiem.pending'],
    ['held', 'pay.perDiem.held'],
    ['in_review', 'pay.perDiem.inReview'],
    ['failed', 'pay.perDiem.failed'],
    ['returned', 'pay.perDiem.returned'],
    ['cancelled', 'pay.perDiem.cancelled'],
  ] as const)('a %s send has its line, and a cancel button only while held', async (state, key) => {
    await diemSheet(locale, { send: sendAt(state, { holdReleasesAt: '2026-12-24T09:00:00Z' }) });
    await press('confirm-send');
    const line = screen.getByTestId('diem-kept').textContent!;
    expect(line).toContain(copy[key].split('{amount}').at(-1)!.split('{')[0]);
    if (locale === 'en' && ['pending', 'held', 'in_review'].includes(state)) expect(text().replace(/Send \S+/g, '')).not.toMatch(/\bsent\b/i);
    expect(screen.queryByTestId('diem-cancel') !== null).toBe(state === 'held');
  });

  it('asks again about a pending send after 3, 10 and 30 seconds, then stops and points to the account', async () => {
    vi.useFakeTimers();
    const t = await diemSheet(locale, { send: sendAt('pending'), get: sendAt('pending') });
    await press('confirm-send');
    const asked = () => t.d.calls.filter((c) => c === 'get').length;
    for (const [at, n] of [[2999, 0], [1, 1], [6999, 1], [1, 2], [19_999, 2]] as const) {
      await act(async () => void (await vi.advanceTimersByTimeAsync(at)));
      expect(asked()).toBe(n);
    }
    expect(screen.queryByTestId('confirm-still-pending')).toBeNull();
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(asked()).toBe(3);
    expect(screen.getByTestId('confirm-still-pending').textContent).toBe(copy['pay.perDiem.stillPending']);
    await act(async () => void (await vi.advanceTimersByTimeAsync(120_000)));
    expect(asked()).toBe(3);
  });

  it('stops asking once it settles', async () => {
    vi.useFakeTimers();
    const t = await diemSheet(locale, { send: sendAt('pending'), get: sendAt('settled') });
    await press('confirm-send');
    await act(async () => void (await vi.advanceTimersByTimeAsync(120_000)));
    expect(t.d.calls.filter((c) => c === 'get')).toHaveLength(1);
    expect(screen.queryByTestId('confirm-still-pending')).toBeNull();
  });

  it('a lost answer offers both ways out, and after a restart only Check and stop', async () => {
    const t = await diemSheet(locale, { send: 'lost' });
    await press('confirm-send');
    expect(screen.getByTestId('diem-locked').textContent).toBe(copy['pay.perDiem.locked']);
    expect([screen.queryByTestId('diem-retry'), screen.queryByTestId('diem-check'), screen.queryByTestId('flow-done')].every(Boolean)).toBe(true);
    cleanup();
    await diemSheet(locale, {}, { d: t.d, sends: t.d.run() });
    expect(screen.queryByTestId('diem-retry')).toBeNull();
    await press('diem-check');
    expect(screen.getByTestId('diem-kept').textContent).toBe(`${copy['pay.perDiem.earlierUnknown']} ${copy['pay.perDiem.nothing']} ${copy['pay.perDiem.lookFirst']}`);
    await press('diem-dismiss');
    expect(screen.queryByTestId('diem-kept')).toBeNull();
  });

  it('has one primary button while an answer is missing: Done, with both ways out beside it (T-1952)', async () => {
    await diemSheet(locale, { send: 'lost' });
    await press('confirm-send');
    const hex = mobileTheme.light.color.action.primary;
    const primary = `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
    expect(['diem-retry', 'diem-check', 'flow-done'].map((id) => getComputedStyle(screen.getByTestId(id)).backgroundColor === primary)).toEqual([false, false, true]);
  });

  /** A browser tab: it shares only the record with the others, so it can vouch for no payment made beside it (T-2031). */
  const web: WebLocks = { request: (name, _o, callback) => callback({ name }) };
  /** The kept banner after the send is read again and has changed. */
  const readAgain = async () => {
    await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));
    return screen.getByTestId('diem-kept').textContent!;
  };
  const tabSheet = async (locks: 'one_screen' | WebLocks, over: Parameters<typeof diemWorld>[0]) => {
    vi.useFakeTimers();
    const d = diemWorld(over);
    await diemSheet(locale, {}, { d, sends: d.run(locks) });
    return d;
  };
  const triedAgain = async (state: string) => {
    const d = await tabSheet(web, { send: 'lost', get: sendAt(state) });
    await press('confirm-send');
    d.world.send = sendAt('pending');
    await press('diem-retry');
    expect(screen.getByTestId('diem-kept').textContent).not.toContain(copy['pay.perDiem.lookFirst']);
    return d;
  };

  it.each([
    ['failed', 'pay.perDiem.failed'],
    ['returned', 'pay.perDiem.returned'],
  ] as const)('web: a pending send later read as %s asks to look first', async (state, key) => {
    await triedAgain(state);
    const line = await readAgain();
    expect(line).toContain(copy[key].split('{amount}').at(-1)!);
    expect(line).toContain(copy['pay.perDiem.lookFirst']);
  });

  it('web: a held send cancelled from the sheet asks to look first', async () => {
    await tabSheet(web, { send: sendAt('held', { holdReleasesAt: '2026-12-24T09:00:00Z' }), get: sendAt('cancelled') });
    await press('confirm-send');
    await press('diem-cancel');
    const line = screen.getByTestId('diem-kept').textContent!;
    expect(line).toContain(copy['pay.perDiem.cancelled']);
    expect(line).toContain(copy['pay.perDiem.lookFirst']);
  });

  it('a phone, its own send: a pending one later read as failed is said plainly', async () => {
    await tabSheet('one_screen', { send: sendAt('pending'), get: sendAt('failed') });
    await press('confirm-send');
    const line = await readAgain();
    expect(line).toContain(copy['pay.perDiem.failed']);
    expect(line).not.toContain(copy['pay.perDiem.lookFirst']);
  });

  it('a phone, a key found on the record: a pending send later read as failed asks to look first', async () => {
    const d = await tabSheet('one_screen', { send: 'lost', get: sendAt('failed') });
    await press('confirm-send');
    cleanup();
    d.world.close = { closed: false, send: sendAt('pending') };
    await diemSheet(locale, {}, { d, sends: d.run() });
    await press('diem-check');
    expect(await readAgain()).toContain(copy['pay.perDiem.lookFirst']);
  });

  it('a kept outcome is shown when the sheet opens, holds the button, and is closed only by the member', async () => {
    const d = diemWorld();
    const sends = d.run();
    await sends.send({ enrolmentId: DIEM, body: { toPartyId: BOB, amount: { minor: '100', currency: 'USD' } } });
    await diemSheet(locale, {}, { d, sends });
    expect(screen.getByTestId('diem-kept')).toBeTruthy();
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).toBe('true');
    cleanup();
    expect(sends.refresh()).toMatchObject({ kept: { id: 1 } });
    await diemSheet(locale, {}, { d, sends });
    await press('diem-dismiss');
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('a record that cannot be read says so, starts nothing, and offers to clear it', async () => {
    const d = diemWorld();
    d.items.set(`zuz.openSend.${ME}`, 'not a record');
    await diemSheet(locale, {}, { d, sends: d.run() });
    expect(screen.getByTestId('diem-unreadable').textContent).toBe(copy['pay.perDiem.unreadable']);
    expect([screen.queryByTestId('diem-retry'), screen.queryByTestId('diem-check')]).toEqual([null, null]);
    await press('confirm-send');
    expect(d.calls).toEqual([]);
    await press('diem-clear');
    expect(screen.queryByTestId('diem-unreadable')).toBeNull();
    expect(screen.getByTestId('diem-said').textContent).toBe(copy['pay.perDiem.cleared']);
  });

  it('a passkey sheet that does not come back gets its own words after a while', async () => {
    vi.useFakeTimers();
    await diemSheet(locale, { send: 'waits' });
    await press('confirm-send');
    expect(screen.queryByTestId('diem-still-asking')).toBeNull();
    await act(async () => void (await vi.advanceTimersByTimeAsync(PASSKEY_WAIT_MS)));
    expect(screen.getByTestId('diem-still-asking').textContent).toBe(copy['pay.perDiem.stillAsking']);
  });
});

describe.each(['en', 'he'] as const)('M15 whose payment, and from where (T-1933 review, %s)', (locale) => {
  const copy = COPY[locale];

  it('a list that fails as the sheet opens is said, with a retry and a way to choose; Send waits', async () => {
    const d = diemWorld({ list: 'fails' });
    const t = await diemSheet(locale, {}, { d, sends: d.run() });
    expect(screen.getByTestId('confirm-source-failed').textContent).toBe(copy['pay.perDiem.listFailed']);
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).toBe('true');
    await press('confirm-source-choose');
    expect(t.router.current()).toContain('/pay/amount?');
    expect(t.router.current()).toContain(`from=${DIEM}`);
    d.world.list = 'ok';
    await press('confirm-source-retry');
    expect(screen.queryByTestId('confirm-source-failed')).toBeNull();
    expect(screen.getByTestId('confirm-source').textContent).toContain('The School');
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('an account no longer in the list is said as the sheet opens, with the way to choose', async () => {
    const d = diemWorld({ list: 'none' });
    await diemSheet(locale, {}, { d, sends: d.run() });
    expect(screen.getByTestId('confirm-source-gone').textContent).toBe(copy['pay.perDiem.gone']);
    expect(screen.getByTestId('confirm-source-choose').textContent).toBe(copy['pay.perDiem.chooseSource']);
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).toBe('true');
  });

  it('an account that cannot pay this person is said, with the way to choose; Send waits', async () => {
    await diemSheet(locale, { reach: 'no' });
    expect(screen.getByTestId('confirm-source-unreachable').textContent).toBe(copy['pay.perDiem.cannotPay']);
    expect(screen.getByTestId('confirm-source-choose')).toBeTruthy();
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).toBe('true');
  });

  it('an older send settled by Try again has its own words and amount, and Send stays for this one', async () => {
    const d = diemWorld({ send: 'lost' });
    const sends = d.run();
    await sends.send({ enrolmentId: DIEM, body: { toPartyId: BOB, amount: { minor: '700', currency: 'USD' } } });
    d.world.send = sendAt('settled', { amount: { minor: '700', currency: 'USD' } });
    const t = await diemSheet(locale, {}, { d, sends });
    await press('diem-retry');
    expect(screen.getByTestId('diem-kept').textContent).toBe((copy as Record<string, string>)['pay.perDiem.earlierSentNoName']!.replace('{amount}', `\u2068${formatMoney({ minor: 700n, currency: 'USD' }, locale)}\u2069`));
    expect(screen.queryByTestId('flow-done')).toBeNull();
    await press('diem-dismiss');
    expect(t.router.current()).toBe('/pay/confirm');
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('Done does not close an outcome that may be another payment’s', async () => {
    const d = diemWorld({ send: 'lost' });
    const sends = d.run();
    const t = await diemSheet(locale, {}, { d, sends });
    await press('confirm-send');
    d.items.set(`zuz.openSend.${ME}`, 'another-tab-key');
    d.world.close = { closed: false, send: sendAt('settled') };
    await press('diem-check');
    expect(screen.getByTestId('diem-kept').textContent).toBe((copy as Record<string, string>)['pay.perDiem.aPaymentSentNoName']!.replace('{amount}', `\u2068${formatMoney({ minor: 5000n, currency: 'USD' }, locale)}\u2069`));
    await press('flow-done');
    expect(sends.refresh()).toMatchObject({ kept: { id: 1 } });
    expect(t.router.current()).toBe('/(tabs)/home');
  });
});

describe.each(['en', 'he'] as const)('M15 what an answer offers (T-1933 review 5, %s)', (locale) => {
  const copy = COPY[locale] as Record<string, string>;
  const fifty = `\u2068${formatMoney({ minor: 5000n, currency: 'USD' }, locale)}\u2069`;
  const refusal = (status: number, code: string, extra: object = {}) => new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as never);
  const kept = () => screen.getByTestId('diem-kept').textContent!;
  /** A send from one sheet, left without closing its answer, then another sheet of the same run. */
  async function older(over: Parameters<typeof diemWorld>[0]) {
    const d = diemWorld(over);
    const sends = d.run();
    await diemSheet(locale, {}, { d, sends });
    await press('confirm-send');
    cleanup();
    return diemSheet(locale, {}, { d, sends });
  }

  it.each([
    ['nothing sent', { send: refusal(422, 'LIMIT_EXCEEDED') }],
    ['not dollars', { send: refusal(422, 'VALIDATION_FAILED', { reason: 'usd_only' }) }],
    ['another operation', { send: refusal(409, 'IDEMPOTENCY_CONFLICT', { reason: 'other_operation' }) }],
    ['one of two settled', { send: refusal(422, 'LIMIT_EXCEEDED') }],
    ['on its way', { send: sendAt('pending') }],
  ])('an older answer (%s) is introduced as an earlier payment, with its amount', async (name, over) => {
    const d = diemWorld(over);
    if (name === 'one of two settled') d.world.during = () => void d.items.set(`zuz.openSend.${ME}`, 'another-tab-key');
    const sends = d.run();
    await diemSheet(locale, {}, { d, sends });
    await press('confirm-send');
    cleanup();
    await diemSheet(locale, {}, { d, sends });
    expect(kept().startsWith(`${copy['pay.perDiem.earlier']!.replace('{amount}', fifty)} `)).toBe(true);
    expect(screen.getByTestId('diem-dismiss')).toBeTruthy();
  });

  it('an older settled one is said once, with one full stop', async () => {
    await older({ send: sendAt('settled', { recipientName: 'Avi E.' }) });
    expect(kept()).toBe(copy['pay.perDiem.earlierSent']!.replace('{amount}', fifty).replace('{name}', '\u2068Avi E.\u2069'));
    expect(kept()).not.toMatch(/\.\u2069?\./);
  });

  it('a name that ends in a full stop gets no second one, in the line or the heading', async () => {
    const d = diemWorld({ send: sendAt('settled', { recipientName: 'Avi E.' }) });
    await diemSheet(locale, {}, { d, sends: d.run() });
    await press('confirm-send');
    expect(text()).toContain('Bob E.');
    expect(kept()).toContain('Avi E.');
    expect(text()).not.toMatch(/\.\u2069?\./);
  });

  it('its own refusal offers Done and nothing to send, and Done closes it', async () => {
    const d = diemWorld({ send: refusal(422, 'LIMIT_EXCEEDED') });
    const sends = d.run();
    const t = await diemSheet(locale, {}, { d, sends });
    await press('confirm-send');
    expect([screen.queryByTestId('confirm-send'), screen.queryByTestId('diem-dismiss')]).toEqual([null, null]);
    await press('flow-done');
    expect(sends.refresh()).toEqual({ state: 'free' });
    expect(t.router.current()).toBe('/(tabs)/home');
  });

  it('a refused answer of the form keeps Send, which closes the refusal and sends again', async () => {
    const d = diemWorld({ send: refusal(422, 'VALIDATION_FAILED', { field: 'recipientContext.category' }) });
    await diemSheet(locale, {}, { d, sends: d.run() });
    await press('confirm-send');
    expect(screen.queryByTestId('diem-dismiss')).toBeNull();
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).not.toBe('true');
    d.world.send = sendAt('settled');
    await press('confirm-send');
    expect(d.calls.filter((c) => c === 'send')).toHaveLength(2);
    expect(screen.getByTestId('flow-done')).toBeTruthy();
  });

  it('Done says why when the answer cannot be closed yet', async () => {
    const d = diemWorld();
    const sends = d.run();
    const t = await diemSheet(locale, {}, { d, sends: { ...sends, acknowledge: async () => false } });
    await press('confirm-send');
    await press('flow-done');
    expect(screen.getByTestId('diem-said').textContent).toBe(copy['pay.perDiem.dismissBusy']);
    expect(t.router.current()).toBe('/pay/confirm');
  });

  it('a check of the account that fails is said, with a retry; Send waits', async () => {
    const d = diemWorld({ reach: 'down' });
    await diemSheet(locale, {}, { d, sends: d.run() });
    expect(screen.getByTestId('confirm-source-unchecked').textContent).toBe(copy['pay.perDiem.notChecked']);
    expect(screen.getByTestId('confirm-source-choose')).toBeTruthy();
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).toBe('true');
    delete d.world.reach;
    await press('confirm-source-retry');
    expect(screen.queryByTestId('confirm-source-unchecked')).toBeNull();
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).not.toBe('true');
  });

  it('Send waits while the account is being checked', async () => {
    const d = diemWorld({ reach: 'waits' });
    await diemSheet(locale, {}, { d, sends: d.run() });
    expect(screen.getByTestId('confirm-send').getAttribute('aria-disabled')).toBe('true');
  });
});

describe.each(['en', 'he'] as const)('a purse call that does not end (T-1974, %s)', (locale) => {
  const copy = COPY[locale] as Record<string, string>;
  const ask = { id: 'r1', status: 'open', requesterPartyId: BOB, payerPartyId: ME, amount: { minor: '500', currency: 'ILS' }, createdAt: '2026-12-23T00:00:00Z', expiresAt: '2026-12-30T00:00:00Z' };
  const never = () => new Promise(() => undefined);
  function mount(page: 'confirm' | 'inbox', sends: PerDiemSends, d: ReturnType<typeof diemWorld>) {
    const pay = { listAccounts: async () => ({ items: [{ id: 'a', currency: 'ILS', settled: { minor: '20000', currency: 'ILS' }, holds: { minor: '0', currency: 'ILS' }, available: { minor: '20000', currency: 'ILS' } }] }), listRequests: async () => ({ items: [ask] }), resolveRecipient: async () => ({ partyId: BOB, canReceive: true }), preview: async (i: { amount: unknown }) => ({ amount: i.amount }), send: never, payRequest: never } as unknown as PayApi;
    const router = memoryRouter('/pay');
    const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(), me: ME, perDiem: { api: d.api, sends }, names: new Map() }, { recipient: BOB, amountText: '5', currency: 'ILS' });
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>{page === 'confirm' ? <ConfirmView model={model} /> : <InboxView model={model} me={ME} />}</RouterProvider>
      </LocaleProvider>,
    );
  }

  it.each([
    ['confirm', 'confirm-send', 'confirm-error'],
    ['inbox', 'inbox-pay-r1', 'inbox-error'],
  ] as const)('on the %s screen says what to do after a while, and a second tab is told why it waits', async (page, button, error) => {
    vi.useFakeTimers();
    const d = diemWorld();
    // Two tabs over one browser lock.
    const held = new Set<string>();
    const locks: WebLocks = {
      async request(name, _o, callback) {
        if (held.has(name)) return callback(null);
        held.add(name);
        try {
          return await callback({ name });
        } finally {
          held.delete(name);
        }
      },
    };
    mount(page, d.run(locks), d);
    await act(async () => undefined);
    await press(button);
    expect(screen.queryByTestId('pay-still-paying')).toBeNull();
    await act(async () => void (await vi.advanceTimersByTimeAsync(PASSKEY_WAIT_MS)));
    expect(screen.getByTestId('pay-still-paying').textContent).toBe(copy['pay.perDiem.stillPaying']);
    cleanup();
    mount(page, d.run(locks), d);
    await act(async () => undefined);
    await press(button);
    expect(screen.getByTestId(error).textContent).toBe(copy['pay.perDiem.busy']);
  });
});

// T-1952: who, the amount large, what they receive and the rate, the source, and then the banners.
describe.each(['en', 'he'] as const)('the confirm sheet in the new look (%s, TST-UX-001)', (locale) => {
  const after = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  const amount = formatMoney({ minor: '5000', currency: 'ILS' }, locale);
  async function sheet(over: Partial<PayApi> = {}, initial: Parameters<typeof createPayModel>[1] = { recipient: BOB, amountText: '50', currency: 'ILS' }) {
    const unused = async () => {
      throw new Error('not used');
    };
    const api = {
      listAccounts: async () => ({ items: [] }),
      listRequests: async () => ({ items: [] }),
      organizations: unused,
      resolveRecipient: async () => ({ partyId: BOB, displayName: 'Avi E.', canReceive: true }),
      preview: async () => ({ amount: { minor: '5000', currency: 'ILS' }, received: { minor: '1300', currency: 'USD' }, rate: '3.85' }),
      send: unused,
      ...over,
    } as unknown as PayApi;
    const model = createPayModel({ pay: api, router: memoryRouter('/pay'), newKey: () => 'k-1', now: () => new Date(), me: ME, locale }, initial);
    render(
      <LocaleProvider value={locale}>
        <ConfirmView model={model} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    return model;
  }

  it('shows the person, the amount, what they receive, then the banners', async () => {
    const model = await sheet();
    act(() => model.store.patch({ needsStepUp: true }));
    const person = screen.getByTestId('confirm-person');
    const sum = screen.getByTestId('confirm-amount');
    const receives = screen.getByTestId('confirm-receives');
    expect(person.textContent).toContain('Avi E.');
    expect(screen.queryByTestId('confirm-change')).toBeNull();
    expect(sum.textContent).toBe(amount);
    expect(parseFloat(getComputedStyle(sum).fontSize)).toBe(mobileTheme.light.typography.moneyHero.fontSize);
    expect(after(person, sum)).toBe(true);
    expect(after(sum, receives)).toBe(true);
    expect(after(receives, screen.getByTestId('confirm-stepup'))).toBe(true);
    expect(screen.getByTestId('confirm-send').textContent).toBe(COPY[locale]['pay.confirm.send'].replace('{amount}', amount));
  });

  it('keeps the large amount on one line at 320 wide with the largest text', async () => {
    const real = vi.mocked(ReactNative.useWindowDimensions).getMockImplementation()!;
    vi.mocked(ReactNative.useWindowDimensions).mockImplementation(() => ({ width: 320, height: 640, scale: 2, fontScale: 2 }));
    try {
      await sheet({}, { recipient: BOB, amountText: '123456789.50', currency: 'ILS' });
      const sum = screen.getByTestId('confirm-amount');
      const size = parseFloat(getComputedStyle(sum).fontSize);
      expect(size).toBe(amountSize(sum.textContent!, mobileTheme.light.typography.moneyHero.fontSize, 280, 2));
      expect(size).toBeLessThan(mobileTheme.light.typography.moneyHero.fontSize);
      expect(getComputedStyle(sum).whiteSpace).toBe('nowrap');
      // The button names the same amount: with large text its number is not broken either.
      const label = Array.from(screen.getByTestId('confirm-send').querySelectorAll('*')).find((e) => !e.children.length && e.textContent!.includes(sum.textContent!))!;
      expect(parseFloat(getComputedStyle(label).fontSize)).toBeLessThan(mobileTheme.light.typography.button.fontSize);
    } finally {
      vi.mocked(ReactNative.useWindowDimensions).mockImplementation(real);
    }
  });

  it('writes the sentence with one full stop after a name that ends with one', async () => {
    await sheet();
    const sentence = screen.getByText((_, e) => !e?.children.length && (e?.textContent ?? '').startsWith(COPY[locale]['pay.confirm.body'].split('{')[0]!) && (e?.textContent ?? '').includes('Avi E'));
    expect(sentence.textContent!.replace(/[\u2068\u2069]/g, '')).toMatch(/Avi E\.$/);
    expect(sentence.textContent).not.toMatch(/\.[\u2069]?\./);
  });

  it('a sheet with nothing to send names no person and no amount', async () => {
    await sheet({}, { recipient: BOB });
    expect(screen.getByTestId('confirm-nothing')).toBeTruthy();
    expect(screen.queryByTestId('confirm-person')).toBeNull();
    expect(screen.queryByTestId('confirm-amount')).toBeNull();
  });

  it('marks the chosen context row as selected, with no character for it', async () => {
    await sheet({}, { recipient: BOB, amountText: '50', currency: 'ILS' });
    cleanup();
    const model = await sheet();
    act(() => model.store.patch({ context: { ...model.store.get().context, enabled: true } }));
    fireEvent.click(screen.getByTestId('context-category-camper'));
    expect(screen.getByTestId('context-category-camper').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('context-category-other').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('context-category-camper').textContent).not.toContain('✓');
  });
});

describe.each(['en', 'he'] as const)('the summary of the steps is a line of labels (%s, TST-UX-001)', (locale) => {
  it('gives each answer its own label, with no dots between them', async () => {
    const handoff = createWhoHandoff();
    const a = wizardMount(locale, async () => ({ items: [{ id: ORG_A, name: 'Org A' }] }), [], 'who', handoff);
    await act(async () => undefined);
    fireEvent.change(screen.getByTestId('who-name'), { target: { value: 'Avi' } });
    fireEvent.click(screen.getByTestId('who-category-camper'));
    fireEvent.change(screen.getByTestId('who-connection'), { target: { value: 'Camp' } });
    fireEvent.click(screen.getByTestId('who-basis-volunteering'));
    await act(async () => void fireEvent.click(screen.getByTestId('who-next')));
    expect(a.router.current()).toContain('/pay/amount');
    cleanup();
    wizardMount(locale, async () => ({ items: [{ id: ORG_A, name: 'Org A' }] }), [], 'confirm', handoff);
    await act(async () => undefined);
    const summary = screen.getByTestId('confirm-summary');
    expect(summary.textContent).not.toContain('·');
    expect(Array.from(summary.children).map((e) => e.textContent)).toEqual(['Avi', COPY[locale]['profile.category.camper'], COPY[locale]['pay.basis.volunteering'], 'Org A', formatMoney({ minor: '5000', currency: 'ILS' }, locale)]);
  });
});

// T-2041: `pay.org.failed` says nothing was sent, so it is never beside a per-diem payment that has left.
describe.each(['en', 'he'] as const)('an organization list that fails beside a per-diem payment (T-2041, %s)', (locale) => {
  const copy = COPY[locale] as Record<string, string>;
  const failed = copy['pay.org.failed']!;

  /** A sheet whose `who` step is done. `orgs` then holds every later read of the list until `fail` is called. */
  async function world(over: Parameters<typeof diemWorld>[0] = {}, locks: 'one_screen' | WebLocks = 'one_screen') {
    const d = diemWorld(over);
    const sends = d.run(locks);
    let done = false;
    const waiting: (() => void)[] = [];
    const list = { fails: false };
    const organizations = async () => {
      if (!done) return { items: [{ id: ORG_A, name: 'Org A' }] };
      if (!list.fails) await new Promise<void>((resolve) => waiting.push(resolve));
      throw new Error('down');
    };
    const pay = { organizations, listAccounts: async () => ({ items: [] }), listRequests: async () => ({ items: [] }), resolveRecipient: async () => ({ partyId: BOB, displayName: 'Bob E.', canReceive: true }), preview: async (i: { amount: unknown }) => ({ amount: i.amount }), send: async () => Promise.reject(new Error('never')) } as unknown as PayApi;
    const router = memoryRouter('/pay/who');
    const handoff = createWhoHandoff();
    const mountView = async (view: 'confirm' | 'who' | 'inbox', source: string | undefined = DIEM) => {
      done = false;
      const model = createPayModel({ pay, router, newKey: () => 'k-1', now: () => new Date(), me: ME, whoHandoff: handoff, capabilities: wizard, locale, perDiem: { api: d.api, sends }, names: new Map() }, { recipient: BOB, amountText: '50', currency: source ? 'USD' : 'ILS', ...(source ? { source } : {}) });
      await model.loadContext();
      await model.loadOrganizations();
      model.setWhoName('Avi');
      model.setContextCategory('camper');
      model.setContextConnection('Camp');
      model.setQualificationBasis('volunteering');
      model.goWhoNext();
      done = true;
      render(
        <LocaleProvider value={locale}>
          <RouterProvider value={router}>{view === 'confirm' ? <ConfirmView model={model} /> : view === 'who' ? <WhoView model={model} /> : <InboxView model={model} me={ME} />}</RouterProvider>
        </LocaleProvider>,
      );
      await act(async () => undefined);
      return model;
    };
    const fail = async () => {
      list.fails = true;
      await act(async () => void waiting.splice(0).forEach((f) => f()));
    };
    const earlier = () => sends.send({ enrolmentId: DIEM, body: { toPartyId: BOB, amount: { minor: '100', currency: 'USD' } } });
    return { d, sends, list, mountView, fail, earlier };
  }

  it('before anything is sent, the sheet says it as it is', async () => {
    const w = await world();
    w.list.fails = true;
    await w.mountView('confirm');
    expect(screen.getByTestId('confirm-org-unavailable').textContent).toBe(failed);
  });

  it.each([
    ['settled', sendAt('settled')],
    ['pending', sendAt('pending')],
    ['held', sendAt('held', { holdReleasesAt: '2026-12-25T09:00:00Z' })],
    ['unanswered', 'lost'],
  ] as const)('this sheet\'s own send, %s: the banner is gone when the list fails after it left', async (_name, send) => {
    const w = await world({ send });
    await w.mountView('confirm');
    await press('confirm-send');
    expect(w.d.calls).toContain('send');
    await w.fail();
    expect(screen.queryByTestId('confirm-org-unavailable')).toBeNull();
    expect(text()).not.toContain(failed);
  });

  it('while the send is out, the words are not said', async () => {
    const w = await world({ send: 'waits' });
    await w.mountView('confirm');
    await press('confirm-send');
    await w.fail();
    expect(screen.getByTestId('confirm-org-unavailable').textContent).toBe(copy['pay.org.notLoaded']);
    expect(text()).not.toContain(failed);
  });

  it.each([
    ['the per-diem sheet', 'confirm', DIEM, 'confirm'],
    ['a purse sheet', 'confirm', 'purse', 'confirm'],
    ['the who screen', 'who', DIEM, 'who'],
  ] as const)('an earlier payment shown on %s: the list is still reported and retried, without the words', async (_name, view, source, id) => {
    const w = await world();
    await w.earlier();
    w.list.fails = true;
    await w.mountView(view, source);
    expect(screen.getByTestId('diem-kept')).toBeTruthy();
    expect(screen.getByTestId(`${id}-org-unavailable`).textContent).toBe(copy['pay.org.notLoaded']);
    expect(screen.getByTestId(`${id}-org-retry`)).toBeTruthy();
    expect(text()).not.toContain(failed);
    // Once the member has closed it, no payment is beside the banner.
    await press('diem-dismiss');
    expect(screen.getByTestId(`${id}-org-unavailable`).textContent).toBe(failed);
  });

  it.each(['confirm', 'who'] as const)('a payment with no answer, found on the %s screen: the words are not said', async (view) => {
    const w = await world({ send: 'lost' });
    await w.earlier();
    w.list.fails = true;
    await w.mountView(view);
    expect(screen.getByTestId('diem-locked')).toBeTruthy();
    expect(screen.getByTestId(`${view}-org-unavailable`).textContent).toBe(copy['pay.org.notLoaded']);
    expect(text()).not.toContain(failed);
  });

  it('payments listed as still on their way, before another one: the words are not said', async () => {
    const w = await world();
    w.d.api.sends = async () => ({ items: [sendAt('pending') as never] });
    await w.mountView('confirm');
    await press('confirm-send');
    await w.fail();
    expect(screen.getByTestId('diem-others')).toBeTruthy();
    expect(screen.getByTestId('confirm-org-unavailable').textContent).toBe(copy['pay.org.notLoaded']);
    expect(text()).not.toContain(failed);
  });

  it('earlier sends shown before another one: the words are not said', async () => {
    const w = await world();
    w.list.fails = true;
    const model = await w.mountView('confirm');
    await act(async () => model.store.patch({ repeat: { amount: { minor: '5000', currency: 'USD' }, sends: [{ id: 's0', state: 'settled', amount: { minor: '5000', currency: 'USD' }, at: '2026-12-24T00:00:00Z' }], unread: [] } as never }));
    expect(screen.getByTestId('confirm-org-unavailable').textContent).toBe(copy['pay.org.notLoaded']);
    expect(text()).not.toContain(failed);
  });

  it('an answered payment the record could not let go of: the words are not said', async () => {
    const w = await world();
    await w.earlier();
    w.d.items.set = () => w.d.items;
    await w.sends.acknowledge(1);
    w.list.fails = true;
    await w.mountView('confirm');
    expect(screen.getByTestId('diem-unwritable')).toBeTruthy();
    expect(screen.getByTestId('confirm-org-unavailable').textContent).toBe(copy['pay.org.notLoaded']);
    expect(text()).not.toContain(failed);
  });

  it.each([
    ['confirm', 'clearable'],
    ['confirm', 'not clearable'],
    ['who', 'clearable'],
    ['who', 'not clearable'],
  ] as const)('a record that cannot be read, on the %s screen, %s: the words are not said', async (view, kind) => {
    const w = await world();
    if (kind === 'clearable') w.d.items.set(`zuz.openSend.${ME}`, 'not a record');
    else
      w.d.items.get = () => {
        throw new Error('no storage');
      };
    w.list.fails = true;
    await w.mountView(view);
    expect(w.sends.refresh()).toMatchObject({ state: 'unreadable', clearable: kind === 'clearable' });
    expect(screen.getByTestId(`${view}-org-unavailable`).textContent).toBe(copy['pay.org.notLoaded']);
    expect(text()).not.toContain(failed);
  });

  const tab: WebLocks = { request: (name, _o, callback) => callback({ name }) };
  it.each([
    ['confirm', 'look first', tab, 'pay.org.notLoaded'],
    ['who', 'look first', tab, 'pay.org.notLoaded'],
    ['confirm', 'plain', 'one_screen', 'pay.org.failed'],
    ['who', 'plain', 'one_screen', 'pay.org.failed'],
  ] as const)('a kept "nothing was sent", on the %s screen, %s', async (view, _name, locks, key) => {
    const w = await world({ send: new ApiError(422, { type: 'about:blank', title: 'INSUFFICIENT_FUNDS', status: 422, code: 'INSUFFICIENT_FUNDS' }) }, locks);
    expect(await w.earlier()).toMatchObject({ kind: 'nothing_sent' });
    w.list.fails = true;
    await w.mountView(view);
    expect(screen.getByTestId('diem-kept').textContent!.includes(copy['pay.perDiem.lookFirst']!)).toBe(key === 'pay.org.notLoaded');
    expect(screen.getByTestId(`${view}-org-unavailable`).textContent).toBe(copy[key]);
  });

  it.each([
    ['an account of this kind', { list: 'per_diem', enrolmentId: DIEM, institutionName: 'The School' }, 'pay.org.notLoaded'],
    ['the list of these accounts', { list: 'per_diems' }, 'pay.org.notLoaded'],
    ['only a purse', { list: 'purse', currency: 'ILS' }, 'pay.org.failed'],
  ] as const)('a question with no sends, and unread: %s', async (_name, unread, key) => {
    const w = await world();
    w.list.fails = true;
    const model = await w.mountView('confirm', 'purse');
    await act(async () => model.store.patch({ repeat: { amount: { minor: '5000', currency: 'ILS' }, sends: [], unread: [unread] } as never }));
    expect(screen.getByTestId('confirm-org-unavailable').textContent).toBe(copy[key]);
  });

  it('the inbox shows the payment and no words about the list', async () => {
    const w = await world();
    await w.earlier();
    w.list.fails = true;
    const model = await w.mountView('inbox');
    await act(() => model.loadOrganizations());
    expect(model.store.get().who.organizations.status).toBe('failed');
    expect(screen.getByTestId('diem-kept')).toBeTruthy();
    expect(text()).not.toContain(failed);
  });

  it('the words that replace it say nothing about a send', () => {
    expect(copy['pay.org.notLoaded']).toBeTruthy();
    expect(failed.startsWith(copy['pay.org.notLoaded']!.split('.')[0]!)).toBe(true);
    expect(copy['pay.org.notLoaded']).not.toContain(copy['pay.perDiem.nothing']!.replace('.', ''));
  });
});

// T-1281: the dead ends of the pay screens, in English and Hebrew.
describe.each(['en', 'he'] as const)('T-1281 the pay screens (%s)', (locale) => {
  const copy = COPY[locale];
  const ils = (minor: string) => ({ minor, currency: 'ILS' as const });
  const CONFLICT = () => new ApiError(409, { type: 'about:blank', title: 'IDEMPOTENCY_CONFLICT', status: 409, code: 'IDEMPOTENCY_CONFLICT' });
  const asked = (id: string, mine: boolean, status: 'open' | 'expired' | 'paid' = 'open') => ({ id, requesterPartyId: mine ? ME : BOB, payerPartyId: mine ? BOB : ME, amount: ils('700'), status, createdAt: '2026-11-10T09:00:00Z', expiresAt: '2026-11-24T09:00:00Z' });

  function payApi(over: Partial<PayApi> = {}): PayApi {
    const unused = async () => {
      throw new Error('not used');
    };
    return {
      organizations: unused,
      lastRecipientContext: unused,
      listAccounts: async () => ({ items: [{ id: 'a', currency: 'ILS', settled: ils('100000'), holds: ils('0'), available: ils('100000') }] }),
      listRequests: async () => ({ items: [] }),
      resolveRecipient: async () => ({ partyId: BOB, displayName: 'Bob E.', canReceive: true }),
      preview: async (i) => ({ amount: i.amount, received: i.amount }),
      send: unused,
      cancelTransfer: unused,
      createRequest: unused,
      createSplit: unused,
      payRequest: unused,
      declineRequest: unused,
      cancelRequest: unused,
      ...over,
    };
  }
  async function show(view: (m: ReturnType<typeof createPayModel>) => React.ReactElement, api: PayApi, initial: Parameters<typeof createPayModel>[1] = {}, over: Partial<Parameters<typeof createPayModel>[0]> = {}) {
    const router = memoryRouter('/pay');
    const model = createPayModel({ pay: api, router, newKey: () => 'k-1', now: () => new Date('2026-11-10T09:00:00Z'), me: ME, locale, ...over }, initial);
    render(
      <LocaleProvider value={locale}>
        <RouterProvider value={router}>{view(model)}</RouterProvider>
      </LocaleProvider>,
    );
    await act(async () => undefined);
    return { router, model };
  }
  const press = async (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)));
  const confirm = (api: PayApi) => show((m) => <ConfirmView model={m} />, api, { recipient: BOB, amountText: '600', currency: 'ILS' });
  const HELD = { holdReleasesAt: '2026-11-10T11:00:00Z' };
  const converted = { received: { minor: '16000', currency: 'USD' as const } };

  it('a hold that is over says so and takes the cancel button and the hold banner away', async () => {
    await confirm(
      payApi({
        preview: async (i) => ({ amount: i.amount, ...converted }),
        send: async (i) => ({ id: 't-1', state: 'pending_hold', amount: i.amount, ...HELD, ...converted }),
        cancelTransfer: async () => {
          throw CONFLICT();
        },
      }),
    );
    await press('confirm-send');
    expect(screen.getByTestId('confirm-hold')).toBeTruthy();
    expect(screen.getByTestId('confirm-receives')).toBeTruthy();
    await press('confirm-cancel-hold');
    expect(screen.getByTestId('confirm-error').textContent).toBe(copy['pay.hold.over']);
    for (const id of ['confirm-cancel-hold', 'confirm-hold', 'confirm-send', 'confirm-receives']) expect(screen.queryByTestId(id), id).toBeNull();
    expect(screen.getByTestId('flow-done')).toBeTruthy();
  });

  it('a cancelled payment in another currency says nothing was received', async () => {
    await confirm(
      payApi({
        preview: async (i) => ({ amount: i.amount, ...converted }),
        send: async (i) => ({ id: 't-1', state: 'pending_hold', amount: i.amount, ...HELD, ...converted }),
        cancelTransfer: async () => ({ id: 't-1', state: 'cancelled', amount: ils('60000'), ...converted }),
      }),
    );
    await press('confirm-send');
    await press('confirm-cancel-hold');
    expect(screen.getByTestId('confirm-notice').textContent).toBe(copy['pay.hold.cancelled']);
    expect(screen.queryByTestId('confirm-both')).toBeNull();
    expect(screen.queryByTestId('confirm-receives')).toBeNull();
  });

  it('a conflict on a send speaks of the payment, not of a request, and keeps Send', async () => {
    await confirm(
      payApi({
        send: async () => {
          throw CONFLICT();
        },
      }),
    );
    await press('confirm-send');
    expect(screen.getByTestId('confirm-error').textContent).toBe(copy['pay.send.conflict']);
    expect(screen.getByTestId('confirm-send')).toBeTruthy();
  });

  it('a request paid into a hold says it is held, and it can be cancelled there', async () => {
    let paid = false;
    const cancels: string[] = [];
    await show(
      (m) => <InboxView model={m} me={ME} />,
      payApi({
        listRequests: async () => ({ items: [asked('r1', false, paid ? 'paid' : 'open')] }),
        payRequest: async () => {
          paid = true;
          return { ...asked('r1', false, 'paid'), transfer: { id: 'tp-1', state: 'pending_hold', amount: ils('700'), ...HELD } };
        },
        cancelTransfer: async (id) => (cancels.push(id), { id, state: 'cancelled', amount: ils('700') }),
      }),
    );
    expect(screen.queryByTestId('inbox-hold')).toBeNull();
    await press('inbox-pay-r1');
    expect(screen.getByTestId('inbox-hold').textContent).toContain(copy['pay.hold.banner']!.split('{until}')[0]);
    expect(screen.getByTestId('inbox-hold').textContent).toContain(formatMoney(ils('700'), locale));
    expect(screen.queryByTestId('inbox-notice')).toBeNull();
    await press('inbox-cancel-hold');
    expect(cancels).toEqual(['tp-1']);
    expect(screen.getByTestId('inbox-notice').textContent).toBe(copy['pay.hold.cancelled']);
    expect(screen.queryByTestId('inbox-hold')).toBeNull();
  });

  it('a hold on a paid request that is over takes its cancel away', async () => {
    await show(
      (m) => <InboxView model={m} me={ME} />,
      payApi({
        listRequests: async () => ({ items: [asked('r1', false)] }),
        payRequest: async () => ({ ...asked('r1', false, 'paid'), transfer: { id: 'tp-1', state: 'pending_hold', amount: ils('700'), ...HELD } }),
        cancelTransfer: async () => {
          throw CONFLICT();
        },
      }),
    );
    await press('inbox-pay-r1');
    await press('inbox-cancel-hold');
    expect(screen.queryByTestId('inbox-hold')).toBeNull();
    expect(screen.getByTestId('inbox-error').textContent).toBe(copy['pay.hold.over']);
  });

  it('an inbox that could not be read says so, not that it is empty, and can be read again', async () => {
    let down = true;
    await show(
      (m) => <InboxView model={m} me={ME} />,
      payApi({
        listRequests: async () => {
          if (down) throw new TypeError('offline');
          return { items: [asked('r1', false)] };
        },
      }),
    );
    expect(screen.getByTestId('inbox-error').textContent).toBe(copy['common.error.generic']);
    expect(screen.queryByText(copy['pay.inbox.empty.title']!)).toBeNull();
    down = false;
    await press('inbox-retry');
    expect(screen.getByTestId('inbox-owed-r1')).toBeTruthy();
    expect(screen.queryByTestId('inbox-retry')).toBeNull();
  });

  it('an expired request has a way on: the asker can ask again, the other is told to have them ask', async () => {
    const { router } = await show((m) => <InboxView model={m} me={ME} />, payApi({ listRequests: async () => ({ items: [asked('mine', true, 'expired'), asked('theirs', false, 'expired'), asked('done', true, 'paid')] }) }));
    const history = () => screen.getByTestId('inbox-history').textContent ?? '';
    expect(history().split(copy['pay.inbox.expired.theirs']!)).toHaveLength(2);
    expect(screen.queryByTestId('inbox-again-theirs')).toBeNull();
    expect(screen.queryByTestId('inbox-again-done')).toBeNull();
    expect(screen.getByTestId('inbox-again-mine').getAttribute('aria-label')).toBe(copy['pay.inbox.askAgain.label']!.replace('{amount}', formatMoney(ils('700'), locale)));
    await press('inbox-again-mine');
    expect(router.current()).toContain('/pay/request?');
    expect(router.current()).toContain(`to=${BOB}`);
  });

  it('split says why its button is off', async () => {
    const { model } = await show((m) => <SplitView model={m} />, payApi());
    expect(screen.queryByTestId('split-why')).toBeNull();
    act(() => model.setSplitTotal('50'));
    expect(screen.getByTestId('split-why').textContent).toBe(copy['pay.split.noOthers']);
    act(() => model.addParticipant(BOB));
    expect(screen.queryByTestId('split-why')).toBeNull();
    act(() => model.setSplitTotal('0.01'));
    expect(screen.getByTestId('split-why').textContent).toBe(copy['pay.split.tooSmall']);
  });

  it('a split naming a member who cannot be asked says to remove them', async () => {
    const { model } = await show(
      (m) => <SplitView model={m} />,
      payApi({
        createSplit: async () => {
          throw new ApiError(404, { type: 'about:blank', title: 'NOT_FOUND', status: 404, code: 'NOT_FOUND' });
        },
      }),
      {},
      { asks: createUnansweredAsks() },
    );
    act(() => (model.addParticipant(BOB), model.setSplitTotal('50')));
    await press('split-create');
    expect(screen.getByTestId('split-error').textContent).toBe(copy['pay.split.memberGone']);
  });

  it.each([
    [false, false, 'pay.recipient.helper.typed'],
    [true, false, 'pay.recipient.helper.noContacts'],
    [false, true, 'pay.recipient.helper.noScan'],
    [true, true, 'pay.recipient.helper'],
  ] as const)('the recipient help names only what is offered (scan %s, contacts %s)', async (scan, pick, key) => {
    await show((m) => <RecipientView model={m} />, payApi(), {}, { camera: { scanOnce: async () => ({ status: 'cancelled' }) }, contacts: { pickOne: async () => ({ status: 'cancelled' }) }, capabilities: async () => ({ features: { 'p2p.scanCode': scan, 'p2p.contactPick': pick } }) });
    expect(screen.getByText(copy[key]!)).toBeTruthy();
  });

  it('with scanning off my code shows no code to scan, and says how to be paid', async () => {
    await show((m) => <QrView model={m} />, payApi(), {}, { capabilities: async () => ({ features: {} }) });
    expect(screen.getByTestId('qr-off').textContent).toBe(copy['pay.qr.off']);
    for (const id of ['qr', 'qr-amount']) expect(screen.queryByTestId(id), id).toBeNull();
    expect(screen.queryByText(copy['pay.qr.body']!)).toBeNull();
    cleanup();
    await show((m) => <QrView model={m} />, payApi(), {}, { capabilities: async () => ({ features: { 'p2p.scanCode': true } }) });
    expect(screen.getByTestId('qr')).toBeTruthy();
    expect(screen.queryByTestId('qr-off')).toBeNull();
  });

  const noCode = () => {
    for (const id of ['qr', 'qr-amount']) expect(screen.queryByTestId(id), id).toBeNull();
    expect(screen.queryByText(copy['pay.qr.body']!)).toBeNull();
    expect(document.body.textContent).not.toContain('zuz://');
  };

  it('my code draws nothing while the flags are being read, and says how to be paid meanwhile', async () => {
    let answer: (v: { features: Record<string, boolean> }) => void = () => undefined;
    await show((m) => <QrView model={m} />, payApi(), {}, { capabilities: () => new Promise((r) => (answer = r)) });
    expect(screen.getByTestId('qr-checking').textContent).toBe(copy['pay.qr.checking']);
    noCode();
    await act(async () => answer({ features: { 'p2p.scanCode': true } }));
    expect(screen.getByTestId('qr')).toBeTruthy();
    expect(screen.queryByTestId('qr-checking')).toBeNull();
  });

  it('my code draws nothing when the flags cannot be read, and offers to try again', async () => {
    let down = true;
    await show((m) => <QrView model={m} />, payApi(), {}, {
      capabilities: async () => {
        if (down) throw new TypeError('offline');
        return { features: { 'p2p.scanCode': true } };
      },
    });
    expect(screen.getByTestId('qr-unchecked').textContent).toBe(copy['pay.qr.unchecked']);
    noCode();
    down = false;
    await press('qr-retry');
    expect(screen.getByTestId('qr')).toBeTruthy();
    for (const id of ['qr-unchecked', 'qr-retry']) expect(screen.queryByTestId(id), id).toBeNull();
  });
});
