// @vitest-environment jsdom
// T-1951 (TST-UX-001, REQ-AGT-010): the consent screen in the app's look. A kept scope is spoken as selected, every scope is written
// in full, and the assistant's own words are its own run of text without direction controls.
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AgentApi } from '../../src/api.ts';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { ConnectView } from './[id].tsx';
import { createConnectModel } from './connect.model.ts';

afterEach(cleanup);

async function mount(locale: Locale, client: { name: string; uri?: string; host?: string } = { name: 'Helper', uri: 'https://helper.test/a', host: 'id.helper.test' }) {
  const calls: unknown[] = [];
  const agent = {
    consent: async () => ({ client, scopes: [{ scope: 'balances:read', tier: 'T0' }, { scope: 'card:freeze', tier: 'T1' }, { scope: 'p2p:propose', tier: 'T2' }] }),
    approveConsent: async (_id: string, kept: string[]) => (calls.push(kept), { redirect: 'x' }),
    denyConsent: async () => (calls.push('no'), { redirect: 'x' }),
  } as unknown as AgentApi;
  render(
    <LocaleProvider value={locale}>
      <ConnectView model={createConnectModel({ agent, id: 'r', open: () => undefined })} />
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return calls;
}
const pressed = () => ['balances:read', 'card:freeze', 'p2p:propose'].map((s) => screen.getByTestId(`connect-scope-${s}`).getAttribute('aria-pressed'));

describe.each(['en', 'he'] as const)('the consent screen (T-1951) (%s)', (locale) => {
  const copy = COPY[locale];

  it('speaks a kept scope as selected, with no written mark, and sends what is kept', async () => {
    const calls = await mount(locale);
    expect(pressed()).toEqual(['true', 'true', 'false']);
    fireEvent.click(screen.getByTestId('connect-scope-card:freeze'));
    expect(pressed()).toEqual(['true', 'false', 'false']);
    expect(document.body.textContent).not.toContain('✓');
    expect(screen.getByTestId('connect-scope-card:freeze').getAttribute('aria-label')).toBe(copy['connect.scope.cardFreeze']);
    await act(async () => void fireEvent.click(screen.getByTestId('connect-approve')));
    expect(calls).toEqual([['balances:read']]);
  });

  it('writes each tier\'s title over its rows, and every scope in full', async () => {
    await mount(locale);
    expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual([copy['connect.title'], copy['connect.tier.read'], copy['connect.tier.act'], copy['connect.tier.propose']]);
    expect(screen.getByTestId('connect-tier-T2').textContent).toContain(copy['connect.proposeHelper']);
    for (const s of ['balancesRead', 'cardFreeze', 'p2pPropose'] as const) expect(document.body.textContent).toContain(copy[`connect.scope.${s}`]);
  });

  it('writes the assistant\'s name and address as their own runs, without direction controls; the address left to right', async () => {
    await mount(locale, { name: 'Bank\n\u202Elmth.\u2069', uri: 'https://x.test/\u202Egnp', host: 'x.test' });
    expect(screen.getByTestId('connect-who').textContent).toContain(copy['connect.asks'].replace('{name}', '\u2068Bank lmth.\u2069'));
    expect(screen.getByTestId('connect-uri').textContent).toBe('\u2066https://x.test/gnp\u2069');
  });

  it('T-1971: the host comes first on the card, above the name and the address', async () => {
    await mount(locale);
    const card = screen.getByTestId('connect-who').textContent ?? '';
    expect(card.indexOf('id.helper.test')).toBeGreaterThanOrEqual(0);
    expect(card.indexOf('id.helper.test')).toBeLessThan(card.indexOf('Helper'));
    expect(card.startsWith(copy['connect.host'].replace('{host}', '\u2066id.helper.test\u2069'))).toBe(true);
  });

  it('T-1971: Connect stands in the scrolled content after the host and the card; Not now stays outside it', async () => {
    await mount(locale);
    // The header stands in a block with the subtitle; that block's parent is what scrolls.
    const scrolled = screen.getByTestId('screen-header').parentElement!.parentElement!;
    expect(scrolled.contains(screen.getByTestId('connect-who'))).toBe(true);
    const approve = screen.getByTestId('connect-approve');
    expect(scrolled.contains(approve)).toBe(true);
    expect(scrolled.contains(screen.getByTestId('connect-decline'))).toBe(false);
    for (const before of ['connect-host', 'connect-who', 'connect-tier-T2']) {
      expect(screen.getByTestId(before).compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING, before).toBeTruthy();
    }
    expect(screen.getByTestId('connect-who').contains(approve)).toBe(false);
  });

  it('T-1971: a request that cannot be shown says so in its own words and offers Not now, which denies it', async () => {
    const calls: unknown[] = [];
    const agent = {
      consent: async () => Promise.reject({ status: 403, code: 'AGENT_NOT_ALLOWED' }),
      denyConsent: async () => (calls.push('no'), { redirect: 'x' }),
    } as unknown as AgentApi;
    render(
      <LocaleProvider value={locale}>
        <ConnectView model={createConnectModel({ agent, id: 'r', open: (url) => calls.push(url) })} />
      </LocaleProvider>,
    );
    await act(async () => undefined);
    expect(screen.getByTestId('connect-unshowable').textContent).toContain(copy['connect.unshowable']);
    expect(screen.queryByTestId('connect-approve')).toBeNull();
    expect(screen.queryByTestId('connect-error')).toBeNull();
    expect(screen.queryByTestId('connect-who')).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId('connect-decline')));
    expect(calls).toEqual(['no', 'x']);
  });

  it('T-1971: what Connect answers stands beside it, not at the top of the screen', async () => {
    await mount(locale);
    for (const scope of ['balances:read', 'card:freeze']) await act(async () => void fireEvent.click(screen.getByTestId(`connect-scope-${scope}`)));
    await act(async () => void fireEvent.click(screen.getByTestId('connect-approve')));
    const error = screen.getByTestId('connect-error');
    expect(screen.getByTestId('connect-tier-T2').compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(error.compareDocumentPosition(screen.getByTestId('connect-approve')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('T-1971: a server that gives no host offers no Connect', async () => {
    const calls = await mount(locale, { name: 'Helper' });
    expect(screen.queryByTestId('connect-approve')).toBeNull();
    expect(screen.getByTestId('connect-no-host').textContent).toContain(copy['connect.noHost']);
    expect(screen.getByTestId('connect-decline')).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it('T-1971: says the name and address are the assistant\'s own words, and gives its host on its own line', async () => {
    await mount(locale);
    expect(screen.getByTestId('connect-own-words').textContent).toBe(copy['connect.ownWords']);
    expect(screen.getByTestId('connect-host').textContent).toBe(copy['connect.host'].replace('{host}', '\u2066id.helper.test\u2069'));
  });
});
