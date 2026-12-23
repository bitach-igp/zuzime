// @vitest-environment jsdom
// T-1185 (added on review 2026-12-08): the `who` screen rendered in English and Hebrew: the ten category rows equal CONTEXT_CATEGORIES in order,
// Next waits for each step, and what was typed shows back as plain text.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { LastRecipientAnswer, PayApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter } from '../../src/navigation.ts';
import { CONTEXT_CATEGORIES, createPayModel, createWhoHandoff } from './pay.model.ts';
import { WhoView } from './who.tsx';

afterEach(cleanup);
const BOB = '22222222-2222-7222-8222-222222222222';

function mount(locale: Locale, last?: Record<string, unknown>) {
  const unused = async () => {
    throw new Error('not used');
  };
  const api: PayApi = {
    lastRecipientContext: async (partyId) => ({ partyId, ...(last ? { context: last } : {}) }) as LastRecipientAnswer,
    organizations: async () => ({ items: [{ id: '44444444-4444-7444-8444-444444444444', name: 'Org A' }] }),
    listAccounts: async () => ({ items: [] }),
    listRequests: async () => ({ items: [] }),
    resolveRecipient: async () => ({ partyId: BOB, displayName: 'Bob E.', canReceive: true }),
    preview: unused,
    send: unused,
    cancelTransfer: unused,
    createRequest: unused,
    createSplit: unused,
    payRequest: unused,
    declineRequest: unused,
    cancelRequest: unused,
  };
  const router = memoryRouter('/pay/who');
  const model = createPayModel({ pay: api, router, newKey: () => 'k', now: () => new Date(), me: '11111111-1111-7111-8111-111111111111', whoHandoff: createWhoHandoff(), capabilities: async () => ({ features: { 'phase1.sendWizard': true, 'phase1.recipientContext': true } }), locale }, { recipient: BOB });
  render(
    <LocaleProvider value={locale}>
      <WhoView model={model} />
    </LocaleProvider>,
  );
  return router;
}
const LAST = { recipientName: 'Avi Cohen', category: 'camper', israelConnection: 'Camp in the north', qualificationBasis: 'volunteering' };
const disabled = () => screen.getByTestId('who-next').getAttribute('aria-disabled') === 'true' || (screen.getByTestId('who-next') as HTMLButtonElement).disabled;

describe.each(['en', 'he'] as const)('WhoView (%s)', (locale) => {
  it('lists exactly CONTEXT_CATEGORIES, in order, with the profile.category copy', async () => {
    mount(locale);
    await act(async () => undefined);
    const rows = CONTEXT_CATEGORIES.map((c) => (screen.getByTestId(`who-category-${c}`).textContent ?? '').replace(/[›‹]$/, ''));
    expect(rows).toEqual(CONTEXT_CATEGORIES.map((c) => COPY[locale][`profile.category.${c}`]));
  });

  it('keeps Next disabled until each step is valid, shows the typed text back as text, and goes on to the amount', async () => {
    const router = mount(locale);
    await act(async () => undefined);
    expect(disabled()).toBe(true);
    fireEvent.change(screen.getByTestId('who-name'), { target: { value: '<b>Avi</b>' } });
    expect(disabled()).toBe(true);
    fireEvent.click(screen.getByTestId('who-category-camper'));
    expect(disabled()).toBe(true);
    fireEvent.change(screen.getByTestId('who-connection'), { target: { value: '<i>Camp</i>' } });
    // T-1186: the basis is still to choose; the only organization is already preselected.
    expect(disabled()).toBe(true);
    fireEvent.click(screen.getByTestId('who-basis-volunteering'));
    expect(disabled()).toBe(false);
    expect((screen.getByTestId('who-name') as HTMLInputElement).value).toBe('<b>Avi</b>');
    expect(screen.queryByText('Avi')).toBeNull();
    expect(screen.getByTestId('who-connection-count').textContent).toContain('11');
    expect(screen.getByTestId('who-member-name').textContent).toContain('Bob E.');
    await act(async () => void fireEvent.click(screen.getByTestId('who-next')));
    expect(router.current()).toBe(`/pay/amount?to=${BOB}&amount=&currency=ILS`);
  });
});

describe.each(['en', 'he'] as const)('WhoView send again notice (%s, T-1392)', (locale) => {
  it('shows one calm line when a field was prefilled, with the values only in the text fields, and nothing when not', async () => {
    mount(locale, LAST);
    await act(async () => undefined);
    const note = screen.getByTestId('who-prefilled');
    expect(note.textContent).toBe(COPY[locale]['pay.who.prefilled']);
    expect(screen.getAllByTestId('who-prefilled')).toHaveLength(1);
    expect((screen.getByTestId('who-name') as HTMLInputElement).value).toBe('Avi Cohen');
    expect((screen.getByTestId('who-connection') as HTMLInputElement).value).toBe('Camp in the north');
    // The prefilled text is the value of the field and nowhere else on the screen.
    expect(screen.queryByText('Avi Cohen')).toBeNull();
    expect(screen.queryByText('Camp in the north')).toBeNull();
    expect(screen.getByTestId('who-category-camper').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('who-basis-volunteering').getAttribute('aria-pressed')).toBe('true');
    // T-1952: the mark is an icon, not a character in the row.
    expect(screen.getByTestId('screen-pay-who').textContent).not.toContain('✓');
    // All five are answered, so Next is open, but only the sender's tap moves on.
    expect(disabled()).toBe(false);
  });

  it('shows no notice when the answer is empty', async () => {
    cleanup();
    mount(locale);
    await act(async () => undefined);
    expect(screen.queryByTestId('who-prefilled')).toBeNull();
    expect((screen.getByTestId('who-name') as HTMLInputElement).value).toBe('');
  });
});
