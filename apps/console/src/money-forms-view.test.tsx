// @vitest-environment jsdom
// T-2222 (TST-PO-001, TST-INS-009): the withdrawal form, the pull form and the approve and reject buttons when the call to the console's own
// server fails: they say it is not confirmed and the button works again. The actions and the passkey ceremony are controllable stubs.
// T-2308 (TST-INS-022, TST-INS-024): the US account page: the form opens on the institution's own entity, Zuz's company is offered only by the
// setting, each state says its next step, and funding is shown and read only while institutions.deposits is on.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
const us = vi.hoisted(() => ({ role: 'admin', locale: 'en', platform: false, usBanking: vi.fn(), usFunding: vi.fn(), capabilities: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock('./request.ts', () => ({ requestContext: async () => ({ landing: { kind: 'dashboard', institution: { id: 'i1', name: 'Hillel', market: 'US' }, role: us.role, paymentReference: 'ref' }, access: 'a', locale: us.locale }) }));
vi.mock('./config.ts', () => ({ getConfig: () => ({ CONSOLE_API_URL: 'http://api', US_BANKING_PLATFORM_HOLDER: us.platform }) }));
vi.mock('./api.ts', async (original) => ({ ...(await original<object>()), institutionApi: () => ({ usBanking: us.usBanking, usFunding: us.usFunding }), memberApi: () => ({ capabilities: us.capabilities }) }));
vi.mock('../app/us-banking/actions.ts', () => ({ startUsBanking: vi.fn(), quoteUsFunding: vi.fn(), requestUsFunding: vi.fn(), approveUsFunding: vi.fn(), cancelUsFunding: vi.fn() }));
vi.mock('../app/payouts/actions.ts', () => ({ createPayout: vi.fn(), approvePayout: vi.fn(), rejectPayout: vi.fn() }));
vi.mock('../app/deposits/actions.ts', () => ({ createAchPull: vi.fn() }));
vi.mock('../app/step-up-flow.ts', () => ({ passkeyStepUp: vi.fn() }));

import { createAchPull } from '../app/deposits/actions.ts';
import { NewPull } from '../app/deposits/Deposits.tsx';
import { approvePayout, createPayout, rejectPayout } from '../app/payouts/actions.ts';
import { Decide, NewPayout } from '../app/payouts/Payouts.tsx';
import { startUsBanking } from '../app/us-banking/actions.ts';
import UsBankingPage from '../app/us-banking/page.tsx';
import { COPY } from './i18n.ts';

const press = async (testId: string) => {
  await act(async () => {
    fireEvent.click(screen.getByTestId(testId));
  });
};
const type = (testId: string, value: string) => fireEvent.change(screen.getByTestId(testId), { target: { value } });
const disabled = (testId: string) => (screen.getByTestId(testId) as HTMLButtonElement).disabled;
const text = (testId: string) => screen.getByTestId(testId).textContent;

beforeEach(() => {
  vi.resetAllMocks();
  let n = 0;
  vi.stubGlobal('crypto', { randomUUID: () => `key-${++n}` });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each(['en', 'he'] as const)('money forms when the console server does not answer (%s)', (locale) => {
  it('the withdrawal form says it is not confirmed, frees the button, and the next press is the same request', async () => {
    const create = vi.mocked(createPayout);
    create.mockRejectedValueOnce(new Error('network down'));
    render(<NewPayout available="1000000" locale={locale} />);
    type('payout-amountText', '6,000');
    type('payout-reference', 'roof');
    await press('payout-submit');
    expect(text('payout-unknown')).toBe(COPY[locale]['payouts.unknown']);
    expect(disabled('payout-submit')).toBe(false);
    create.mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN' });
    await press('payout-submit');
    expect(text('payout-unknown')).toBe(COPY[locale]['payouts.unknown']);
    create.mockResolvedValueOnce({ ok: true, value: {} as never });
    await press('payout-submit');
    expect(create.mock.calls.map((c) => c[1])).toEqual(['key-1', 'key-1', 'key-1']);
    expect(router.push).toHaveBeenCalledWith('/payouts');
  });

  it('a refused withdrawal shows its own words', async () => {
    vi.mocked(createPayout).mockResolvedValueOnce({ ok: false, code: 'INSUFFICIENT_FUNDS' });
    render(<NewPayout available="1000000" locale={locale} />);
    type('payout-amountText', '10');
    type('payout-reference', 'r');
    await press('payout-submit');
    expect(text('payout-error')).toBe(COPY[locale]['payouts.insufficient']);
  });

  it('the pull form says it is not confirmed, frees the button, and the next press is the same request', async () => {
    const create = vi.mocked(createAchPull);
    create.mockRejectedValueOnce(new Error('network down'));
    render(<NewPull locale={locale} />);
    type('pull-amount', '10,000');
    await press('pull-submit');
    expect(text('pull-unknown')).toBe(COPY[locale]['deposits.unknown']);
    expect(disabled('pull-submit')).toBe(false);
    create.mockResolvedValueOnce({ ok: true, value: {} as never });
    await press('pull-submit');
    expect(create.mock.calls.map((c) => c[1])).toEqual(['key-1', 'key-1']);
    expect(screen.queryByTestId('pull-unknown')).toBeNull();
    expect((screen.getByTestId('pull-amount') as HTMLInputElement).value).toBe('');
  });

  it('approve and reject say it is not confirmed and work again', async () => {
    vi.mocked(approvePayout).mockRejectedValueOnce(new Error('network down'));
    vi.mocked(rejectPayout).mockRejectedValueOnce(new Error('network down'));
    render(<Decide payoutId="p1" locale={locale} />);
    for (const button of ['approve-p1', 'reject-p1']) {
      type('reason-p1', 'why');
      await press(button);
      expect(text('payout-unknown')).toBe(COPY[locale]['payouts.decide.unknown']);
      expect([disabled('approve-p1'), disabled('reject-p1')]).toEqual([false, false]);
    }
    expect([vi.mocked(approvePayout).mock.calls.length, vi.mocked(rejectPayout).mock.calls.length]).toEqual([1, 1]);
  });
});

describe.each(['en', 'he'] as const)('the US account page (T-2308, %s)', (locale) => {
  const copy = COPY[locale];
  const show = async (banking: object, o: { deposits?: boolean; platform?: boolean; role?: string } = {}) => {
    Object.assign(us, { locale, role: o.role ?? 'admin', platform: o.platform ?? false });
    us.usBanking.mockResolvedValue(banking);
    us.usFunding.mockResolvedValue({ items: [] });
    us.capabilities.mockResolvedValue({ features: { 'institutions.deposits': o.deposits ?? false } });
    render(await UsBankingPage());
  };
  const notLinked = { status: 'not_linked', moneyOpen: false };
  const own = (status: string, moneyOpen = false) => ({ status, moneyOpen, holder: 'institution' });
  const page = () => document.body.textContent;

  it('the form opens on the own entity, says why and that it is fixed, and does not offer Zuz\'s company', async () => {
    await show(notLinked);
    expect(text('start-holder-institution')).toBe(copy['usbank.start.holder.institution']);
    expect(text('start-holder-note')).toBe(copy['usbank.start.holder.note']);
    expect(text('start-entity-note')).toBe(copy['usbank.start.entity.note']);
    expect(screen.queryByTestId('start-holder-platform')).toBeNull();
    expect(page()).not.toContain(copy['usbank.start.holder.platform']);
    vi.mocked(startUsBanking).mockResolvedValue({ ok: true, value: { status: 'pending', holder: 'institution', sharesPlatformAccount: false, formUrl: 'https://bank.example/form' } });
    type('start-legal-name', 'American Friends of Hillel');
    type('start-ein', '12-3456789');
    await press('start-submit');
    expect(vi.mocked(startUsBanking).mock.calls).toEqual([[{ holder: 'institution', usEntity: { legalName: 'American Friends of Hillel', ein: '12-3456789' } }, 'key-1']]);
    expect(text('start-opened')).toContain(copy['usbank.start.opened']);
    expect(screen.getByTestId('start-opened').querySelector('a')?.getAttribute('href')).toBe('https://bank.example/form');
  });

  it('with the setting on, Zuz\'s company is a second choice and the own entity is still the first', async () => {
    await show(notLinked, { platform: true });
    const radio = (id: string) => screen.getByTestId(id) as HTMLInputElement;
    expect([radio('start-holder-institution').checked, radio('start-holder-platform').checked]).toEqual([true, false]);
    expect([...document.querySelectorAll('input[type=radio]')].map((e) => e.getAttribute('data-testid'))).toEqual(['start-holder-institution', 'start-holder-platform']);
    expect(text('start-holder-note')).toBe(copy['usbank.start.holder.note']);
    await press('start-holder-platform');
    expect(screen.queryByTestId('start-ein')).toBeNull();
    vi.mocked(startUsBanking).mockResolvedValue({ ok: false, code: 'FORBIDDEN' });
    await press('start-submit');
    expect(vi.mocked(startUsBanking).mock.calls[0]![0]).toEqual({ holder: 'platform' });
  });

  it('a resumed application asks nothing again, with the setting on or off', async () => {
    vi.mocked(startUsBanking).mockResolvedValue({ ok: false, code: 'FORBIDDEN' });
    for (const platform of [false, true]) {
      await show(own('pending'), { platform });
      for (const id of ['start-holder-institution', 'start-holder-platform', 'start-holder-note', 'start-entity-note', 'start-legal-name', 'start-ein']) expect(screen.queryByTestId(id), id).toBeNull();
      expect(text('start-submit')).toBe(copy['usbank.start.continue']);
      await press('start-submit');
      expect(vi.mocked(startUsBanking).mock.lastCall![0]).toEqual({ holder: 'institution' });
      cleanup();
    }
  });

  it.each([
    [notLinked, 'admin', 'not_linked', 'start'],
    [notLinked, 'finance', 'not_linked', 'ask_admin'],
    [own('pending'), 'admin', 'pending', 'pending'],
    [own('needs_info'), 'admin', 'needs_info', 'needs_info'],
    [own('rejected'), 'admin', 'rejected', 'rejected'],
    [own('approved'), 'admin', 'approved_kyb', 'review'],
    [own('approved', true), 'admin', 'approved', 'roster'],
  ] as const)('%o for %s says where it stands and one next step', async (banking, role, state, next) => {
    await show(banking, { role });
    expect(text('usbank-state')).toContain(copy[`usbank.state.${state}`]);
    expect(text('usbank-next')).toBe(copy[`usbank.next.${next}`]);
    const steps = (Object.keys(copy) as (keyof typeof copy)[]).filter((k) => k.startsWith('usbank.next.') && page()!.includes(copy[k]));
    expect(steps).toEqual([`usbank.next.${next}`]);
  });

  it('with deposits off nothing of funding is shown or read, and the page speaks of the beneficiaries\' accounts', async () => {
    await show(own('approved', true));
    expect(us.usFunding).not.toHaveBeenCalled();
    expect(screen.queryByTestId('fund-amount')).toBeNull();
    expect(page()).not.toContain(copy['usbank.fund.title']);
    expect(page()).toContain(copy['usbank.intro.beneficiaries']);
    expect(page()).not.toContain(copy['usbank.intro']);
    cleanup();
    await show(notLinked);
    expect(page()).toContain(copy['usbank.state.not_linked.explain.beneficiaries']);
    expect(page()).not.toContain(copy['usbank.state.not_linked.explain']);
  });

  it('with deposits on funding is read and shown', async () => {
    await show(own('approved', true), { deposits: true });
    expect(us.usFunding.mock.calls).toEqual([['i1']]);
    expect(screen.getByTestId('fund-amount')).toBeTruthy();
    expect(page()).toContain(copy['usbank.intro']);
    expect(text('usbank-next')).toBe(copy['usbank.next.fund']);
    cleanup();
    await show(notLinked, { deposits: true });
    expect(page()).toContain(copy['usbank.state.not_linked.explain']);
  });

  it('capabilities that cannot be read offer no funding', async () => {
    Object.assign(us, { locale, role: 'admin', platform: false });
    us.usBanking.mockResolvedValue(own('approved', true));
    us.capabilities.mockRejectedValue(new Error('down'));
    render(await UsBankingPage());
    expect(us.usFunding).not.toHaveBeenCalled();
    expect(screen.queryByTestId('fund-amount')).toBeNull();
  });
});
