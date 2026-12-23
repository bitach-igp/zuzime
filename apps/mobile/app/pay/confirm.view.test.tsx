// @vitest-environment jsdom
// T-1105 review round 1: the confirm sheet shows the context problem next to the field the API named, the statement's included.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ApiError } from '@zuz/sdk';
import type { PayApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { PasskeyCancelled } from '../../src/passkeys.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { ConfirmView } from './confirm.tsx';
import { createPayModel, createWhoHandoff, QUALIFICATION_BASES } from './pay.model.ts';
import { WhoView } from './who.tsx';

afterEach(cleanup);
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
    expect(screen.getByTestId(`who-org-${ORG_A}`).textContent).toContain('✓');
    expect(screen.queryByTestId('who-org-unavailable')).toBeNull();
    expect(nextDisabled()).toBe(true);
  });

  it('with two organizations nothing is preselected until one is tapped', async () => {
    wizardMount(locale, async () => ({ items: [{ id: ORG_A, name: 'Org A' }, { id: ORG_B, name: 'Org B' }] }));
    await act(async () => undefined);
    expect(screen.getByTestId(`who-org-${ORG_A}`).textContent).not.toContain('✓');
    fireEvent.click(screen.getByTestId(`who-org-${ORG_B}`));
    expect(screen.getByTestId(`who-org-${ORG_B}`).textContent).toContain('✓');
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
      expect(screen.getByTestId(`who-org-${ORG_A}`).textContent).toContain('✓');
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
