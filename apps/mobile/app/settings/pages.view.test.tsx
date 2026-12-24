// @vitest-environment jsdom
// T-1954 (TST-UX-001): the pages behind Settings in the app's look: the chosen row of a choice, the avatar of the name, and the
// scopes of a connected assistant.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AgentGrant, DisplayNameApi, PreferencesApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import type { ReactNode } from 'react';
import { AppearanceView } from './appearance.tsx';
import { createAppearanceModel, createSharedAppearance } from './appearance.model.ts';
import { AssistantsView } from './assistants/index.tsx';
import { createGrantsModel } from './assistants/grants.model.ts';
import { CurrencyView } from './currency.tsx';
import { createCurrencyModel } from './currency.model.ts';
import { NameView } from './name.tsx';
import { createNameModel } from './name.model.ts';

afterEach(cleanup);

const show = async (node: ReactNode, locale: Locale = 'en') => {
  render(<LocaleProvider value={locale}>{node}</LocaleProvider>);
  await act(async () => undefined);
};
const icon = (id: string, name: string) => screen.getByTestId(id).querySelector(`img[src*="${name}"]`);
const preferences: PreferencesApi = { get: async () => ({ theme: 'dark', receiveCurrency: 'ILS' }) as never, set: async () => new Promise<never>(() => undefined) };

/** The rows of a choice: the chosen one is spoken as selected and has the check; none has a chevron. */
async function chosen(ids: string[], selected: string) {
  await waitFor(() => expect(icon(selected, 'check')).not.toBeNull());
  for (const id of ids) {
    expect(screen.getByTestId(id).getAttribute('aria-pressed'), id).toBe(String(id === selected));
    expect(icon(id, 'chevron'), id).toBeNull();
    if (id !== selected) expect(icon(id, 'check'), id).toBeNull();
    expect(screen.getByTestId(id).textContent, id).not.toContain('\u2713');
  }
}

for (const locale of ['en', 'he'] as const) {
  describe(`Settings pages (${locale})`, () => {
    it('Appearance marks the choice as selected, and moves the mark with a tap', async () => {
      await show(<AppearanceView model={createAppearanceModel({ preferences, shared: createSharedAppearance() })} />, locale);
      const ids = ['appearance-system', 'appearance-light', 'appearance-dark'];
      await chosen(ids, 'appearance-dark');
      expect(screen.getByTestId('appearance-dark').getAttribute('aria-label')).toBe(COPY[locale]['appearance.dark']);
      await act(async () => void fireEvent.click(screen.getByTestId('appearance-light')));
      await chosen(ids, 'appearance-light');
    });

    it('Receiving currency marks the choice as selected', async () => {
      await show(<CurrencyView model={createCurrencyModel({ preferences })} />, locale);
      await chosen(['currency-as_sent', 'currency-ILS', 'currency-USD'], 'currency-ILS');
    });
  });
}

describe('Your name', () => {
  const displayName: DisplayNameApi = { get: async () => ({ displayName: 'Avi E.', firstName: 'Avi', lastInitial: 'E' }), set: async () => ({}) };

  it('shows the avatar over the two fields, which changes as the member types', async () => {
    await show(<NameView model={createNameModel({ displayName })} />);
    const avatar = () => screen.getByTestId('name-avatar');
    expect(avatar().textContent).toBe('A');
    expect(avatar().compareDocumentPosition(screen.getByTestId('name-first')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.change(screen.getByTestId('name-first'), { target: { value: 'dana' } });
    expect(avatar().textContent).toBe('D');
    fireEvent.change(screen.getByTestId('name-first'), { target: { value: '' } });
    await waitFor(() => expect(avatar().querySelector('img[src*="user-round"]')).not.toBeNull());
  });

  it.each(['en', 'he'] as const)('%s: T-2053: a name ending in a period is its own run, as it is now and as it will be', async (locale) => {
    await show(<NameView model={createNameModel({ displayName })} />, locale);
    await waitFor(() => screen.getByTestId('name-current'));
    const run = '\u2068Avi E.\u2069';
    expect(screen.getByTestId('name-current').textContent).toBe(COPY[locale]['name.current'].replace('{name}', run));
    expect(screen.getByTestId('name-preview').textContent).toBe(COPY[locale]['name.preview'].replace('{name}', run));
  });
});

describe('Assistants', () => {
  const grant: AgentGrant = { id: 'g1', clientId: 'https://a.example/c', clientName: 'Trip Planner', scopes: ['balances:read', 'card:freeze'], createdAt: '2026-10-01T09:00:00Z' };

  for (const locale of ['en', 'he'] as const) {
    it(`${locale}: each thing an assistant can do is marked by an icon, not a character`, async () => {
      await show(<AssistantsView model={createGrantsModel({ grants: { listAgentGrants: async () => ({ items: [grant] }), revokeAgentGrant: async () => undefined, activity: async () => ({ items: [] }) } })} />, locale);
      for (const scope of grant.scopes) {
        const id = `grant-g1-scope-${scope}`;
        expect(screen.getByTestId(id).textContent).toBe(COPY[locale][`grants.scope.${scope}` as keyof (typeof COPY)['en']]);
        await waitFor(() => expect(icon(id, 'check')).not.toBeNull());
      }
      expect(screen.getByTestId('grant-g1').textContent).not.toContain('\u2022');
    });

    it(`${locale}: T-1971: the name stands with its host, when the server gives one`, async () => {
      await show(<AssistantsView model={createGrantsModel({ grants: { listAgentGrants: async () => ({ items: [{ ...grant, clientHost: 'a.example' }, { ...grant, id: 'g2' }] }), revokeAgentGrant: async () => undefined, activity: async () => ({ items: [] }) } })} />, locale);
      expect(screen.getByTestId('grant-g1-host').textContent).toBe(COPY[locale]['connect.host'].replace('{host}', '\u2066a.example\u2069'));
      expect(screen.queryByTestId('grant-g2-host')).toBeNull();
    });
  }
});
