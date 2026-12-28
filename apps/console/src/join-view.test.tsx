// @vitest-environment jsdom
// TST-INS-031 (T-2081): the add-a-beneficiary page and the roster's link to it. The link is on the screen once and in no address; a copy
// the browser refuses leaves it selected. The server action is a controllable stub.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ roster: vi.fn(), cohorts: vi.fn() }));
const ctx = vi.hoisted(() => ({ landing: {} as Record<string, unknown>, access: 'a' as string | undefined, features: {} as Record<string, boolean>, capabilities: vi.fn() }));

vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock('./request.ts', () => ({ requestContext: async () => ({ landing: ctx.landing, access: ctx.access, locale: 'en' }) }));
vi.mock('./config.ts', () => ({ getConfig: () => ({ CONSOLE_API_URL: 'http://api' }) }));
vi.mock('./api.ts', async (original) => ({ ...(await original<object>()), institutionApi: () => api, memberApi: () => ({ capabilities: ctx.capabilities }) }));
vi.mock('../app/roster/Roster.tsx', () => ({ RosterTable: () => null }));
vi.mock('../app/roster/join/actions.ts', () => ({ addBeneficiary: vi.fn() }));

import { addBeneficiary } from '../app/roster/join/actions.ts';
import { AddBeneficiary } from '../app/roster/join/AddBeneficiary.tsx';
import JoinPage from '../app/roster/join/page.tsx';
import RosterPage from '../app/roster/page.tsx';
import { COPY } from './i18n.ts';

const add = vi.mocked(addBeneficiary);
const TOKEN = 'test-token-of-the-link';
const LINK = `https://app.example/join#t=${TOKEN}`;
const made = { ok: true as const, value: { url: LINK, expiresAt: '2027-01-04T22:30:00.000Z' } };
const writeText = vi.fn();
const field = () => screen.queryByTestId('join-link') as HTMLInputElement | null;
const name = () => screen.getByTestId('join-name') as HTMLInputElement;
const send = async (who = 'Dana') => {
  fireEvent.change(name(), { target: { value: who } });
  await act(async () => {
    fireEvent.submit(name().closest('form')!);
  });
};
const click = async (id: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(id));
  });
};

beforeEach(() => {
  add.mockReset();
  add.mockResolvedValue(made);
  writeText.mockReset();
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  ctx.landing = { kind: 'dashboard', institution: { id: 'i1', name: 'Hillel', market: 'US' }, role: 'finance', paymentReference: 'ref' };
  ctx.access = 'a';
  ctx.features = { 'phase1.joinPage': true };
  ctx.capabilities.mockReset();
  ctx.capabilities.mockImplementation(async () => ({ features: ctx.features }));
  api.roster.mockResolvedValue({ items: [{ memberId: 'm1' }] });
  api.cohorts.mockResolvedValue({ items: [] });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe.each(['en', 'he'] as const)('the form and the link in %s (T-2081)', (locale) => {
  it('has one field, then the link once, read-only, with its end date and the WhatsApp line', async () => {
    const { container } = render(<AddBeneficiary locale={locale} />);
    expect(container.querySelectorAll('input')).toHaveLength(1);
    expect(name().closest('label')?.textContent).toContain(COPY[locale]['join.name']);
    expect(screen.getByTestId('join-add').textContent).toBe(COPY[locale]['join.add']);
    await send();
    expect(add.mock.calls.map((c) => c[0])).toEqual(['Dana']);
    expect(field()?.value).toBe(LINK);
    expect(field()?.readOnly).toBe(true);
    expect(container.innerHTML.split(TOKEN)).toHaveLength(2);
    expect(container.querySelectorAll('input')).toHaveLength(1);
    // The day in Israel, not the UTC one.
    expect(screen.getByTestId('join-until').textContent).toMatch(/\b5\b.*2027/);
    expect(screen.getByTestId('join-send').textContent).toBe(COPY[locale]['join.send']);
    expect(screen.getByTestId('join-copy').textContent).toBe(COPY[locale]['join.copy']);
    await click('join-copy');
    expect(writeText.mock.calls).toEqual([[LINK]]);
    expect(screen.getByTestId('join-copy-line').textContent).toBe(COPY[locale]['join.copied']);
  });

  it('a copy the browser refuses leaves the link selected', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    render(<AddBeneficiary locale={locale} />);
    await send();
    await click('join-copy');
    expect(document.activeElement).toBe(field());
    expect([field()?.selectionStart, field()?.selectionEnd]).toEqual([0, LINK.length]);
    expect(screen.getByTestId('join-copy-line').textContent).toBe(COPY[locale]['join.copyFailed']);
  });
});

describe('where the link is (T-2081)', () => {
  it('is in no address, href, storage, cookie or log, and no window is opened', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const { container } = render(<AddBeneficiary locale="en" />);
    await send();
    await click('join-copy');
    for (const e of container.querySelectorAll('[href],[src],[action]')) expect(`${e.getAttribute('href')} ${e.getAttribute('src')} ${e.getAttribute('action')}`).not.toMatch(/test-token|wa\.me|whatsapp/i);
    expect(`${location.href} ${document.cookie} ${JSON.stringify(localStorage)} ${JSON.stringify(sessionStorage)} ${JSON.stringify(history.state)}`).not.toContain(TOKEN);
    expect(open).not.toHaveBeenCalled();
    for (const l of logs) expect(l).not.toHaveBeenCalled();
  });

  it('goes when the page is left, and with the next person', async () => {
    const { container } = render(<AddBeneficiary locale="en" />);
    await send();
    expect(field()).not.toBeNull();
    fireEvent(window, new Event('pagehide'));
    expect(container.innerHTML).not.toContain(TOKEN);
    await send('Noa');
    await click('join-next');
    expect(container.innerHTML).not.toContain(TOKEN);
    expect(name().value).toBe('');
  });

  it('a browser with no clipboard also leaves the link selected', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    render(<AddBeneficiary locale="en" />);
    await send();
    await click('join-copy');
    expect(document.activeElement).toBe(field());
  });
});

describe('a press with no link (T-2081)', () => {
  it('no answer: an alert, the name stays, and the next press has the same key; the replay says the person was added', async () => {
    add.mockRejectedValueOnce(new Error('network down'));
    render(<AddBeneficiary locale="en" />);
    await send();
    const line = () => screen.getByTestId('join-line');
    expect(line().getAttribute('role')).toBe('alert');
    expect(line().textContent).toBe(COPY.en['join.unknown']);
    expect(name().value).toBe('Dana');
    add.mockResolvedValueOnce({ ok: true, value: { expiresAt: made.value.expiresAt } });
    await send();
    expect(add.mock.calls[1]?.[1]).toBe(add.mock.calls[0]?.[1]);
    expect(line().getAttribute('role')).toBe('status');
    expect(line().textContent).toBe(COPY.en['join.added'].replace('{name}', 'Dana'));
    expect(field()).toBeNull();
    expect(name().value).toBe('');
  });

  it('a second press while the first is unanswered sends nothing', async () => {
    let answer!: (v: typeof made) => void;
    add.mockReturnValueOnce(new Promise((r) => (answer = r)));
    render(<AddBeneficiary locale="en" />);
    await send();
    expect((screen.getByTestId('join-add') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.submit(name().closest('form')!);
    });
    expect(add).toHaveBeenCalledTimes(1);
    await act(async () => {
      answer(made);
    });
    expect(field()?.value).toBe(LINK);
  });
});

describe('who reaches the page, and the link on the roster (T-2081)', () => {
  const rosterLinks = async () => render(await RosterPage({ searchParams: Promise.resolve({}) })).container.querySelectorAll('a[href="/roster/join"]');

  it.each(['finance', 'admin'])('%s with the flag on: the form, and one link on the roster', async (role) => {
    ctx.landing['role'] = role;
    render(await JoinPage());
    expect(name()).toBeTruthy();
    expect(await rosterLinks()).toHaveLength(1);
  });

  it('staff, the flag off, and capabilities that cannot be read: sent to the roster, which has no link', async () => {
    const refused = async () => {
      await expect(JoinPage()).rejects.toThrow('redirect /roster');
      expect(await rosterLinks()).toHaveLength(0);
      cleanup();
    };
    ctx.landing['role'] = 'staff';
    await refused();
    ctx.landing['role'] = 'admin';
    ctx.features = { 'phase1.joinPage': false };
    await refused();
    ctx.capabilities.mockRejectedValue(new Error('down'));
    await refused();
  });

  it('a person who is not signed in is sent to the roster too', async () => {
    ctx.access = undefined;
    await expect(JoinPage()).rejects.toThrow('redirect /roster');
  });
});
