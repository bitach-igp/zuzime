// @vitest-environment jsdom
// T-1955: the family and membership screens in the new look, over their real models and a fake API.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import { mobileTheme } from '@zuz/tokens';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { COPY, LocaleProvider, type Locale } from '../../src/i18n.ts';
import { memoryRouter, RouterProvider } from '../../src/navigation.ts';
import { createBillingModel } from './billing.model.ts';
import { BillingView } from './billing.tsx';
import { createControlsModel } from './controls.model.ts';
import { FunderControlsView } from './controls.tsx';
import { createFamilyModel } from './family.model.ts';
import { FamilyView } from './family.tsx';
import { createMemberModel } from './member.model.ts';
import { MemberView } from './member.tsx';
import { createPlansModel } from './plans.model.ts';
import { FunderPlansView } from './plans.tsx';

const phone = vi.hoisted(() => ({ width: 390, fontScale: 1 }));
vi.mock('react-native', async (orig) => ({ ...(await orig<typeof ReactNative>()), useWindowDimensions: () => ({ width: phone.width, height: 844, scale: 1, fontScale: phone.fontScale }) }));

afterEach(() => {
  cleanup();
  Object.assign(phone, { width: 390, fontScale: 1 });
});

type Deps<F extends (deps: never, ...rest: never[]) => unknown> = Parameters<F>[0];
const usd = (minor: string) => ({ currency: 'USD' as const, minor });
const id = (testID: string) => screen.getByTestId(testID);
const press = async (testID: string) => act(async () => void fireEvent.click(id(testID)));
async function mount(view: ReactNode, locale: Locale = 'en', router = memoryRouter('/funder/family')) {
  render(
    <LocaleProvider value={locale}>
      <RouterProvider value={router}>{view}</RouterProvider>
    </LocaleProvider>,
  );
  await act(async () => undefined);
  return router;
}

const card = { id: 'c1', type: 'virtual', status: 'active', last4: '4242', controls: { atm: true, online: true, blockedMccs: [], agentPurchases: { mode: 'off' } }, lockedByFunder: [], tokens: [] };
const problem = (code: string) => Object.assign(new Error(code), { code, status: code === 'NOT_FOUND' ? 404 : 500 });
function controls(answers: (() => unknown)[]) {
  let reads = 0;
  const cards = { getCard: async () => answers[Math.min(reads++, answers.length - 1)]!(), updateControls: async () => card, setStatus: async () => card };
  const model = createControlsModel({ cards, newKey: () => 'key-1' } as unknown as Deps<typeof createControlsModel>, 'c1');
  return { model, reads: () => reads };
}

describe.each(['en', 'he'] as const)('card controls that did not load (%s)', (locale) => {
  it('offers Try again, which reads the card again', async () => {
    const t = controls([
      () => {
        throw problem('INTERNAL');
      },
      () => card,
    ]);
    await mount(<FunderControlsView model={t.model} />, locale);
    expect(id('controls-error')).toBeTruthy();
    expect(id('controls-retry').textContent).toBe(COPY[locale]['common.retry']);
    await press('controls-retry');
    expect(t.reads()).toBe(2);
    expect(id('controls-toggle-online')).toBeTruthy();
    expect(screen.queryByTestId('controls-retry')).toBeNull();
  });

  it('has a way out to the family, and leaves nothing behind it', async () => {
    const t = controls([
      () => {
        throw problem('INTERNAL');
      },
    ]);
    const router = memoryRouter('/funder/family');
    router.push('/funder/controls');
    await mount(<FunderControlsView model={t.model} />, locale, router);
    await press('controls-leave');
    expect(router.history).toEqual(['/funder/family']);
  });

  it('shows an empty state for a card that is no longer theirs, with the way out and no Try again', async () => {
    const t = controls([
      () => {
        throw problem('NOT_FOUND');
      },
    ]);
    const router = await mount(<FunderControlsView model={t.model} />, locale);
    expect(id('controls-empty').textContent).toContain(COPY[locale]['controls.error.notFound']);
    expect(screen.queryByTestId('controls-retry')).toBeNull();
    await press('controls-leave');
    expect(router.history).toEqual(['/funder/family']);
  });
});

const activity = {
  displayName: 'Dana Levi',
  spendByCategory: [{ category: 'groceries', amount: usd('2500') }],
  transactions: [{ id: 't1', kind: 'card', direction: 'out', amount: usd('2500'), state: 'settled', at: '2026-12-01T10:00:00Z' }],
  cards: [{ id: 'c1', last4: '4242', status: 'active' }],
};
const member = (answer: () => unknown) => createMemberModel({ funder: { member: async () => answer() } } as unknown as Deps<typeof createMemberModel>, 'p1');

describe('a member (T-1955)', () => {
  it('is an avatar and a name, the bar is decoration and each row has its icon', async () => {
    await mount(<MemberView model={member(() => activity)} />);
    expect(id('member-avatar').textContent).toBe('D');
    expect(id('member-bar-groceries').textContent).toContain('$25.00');
    expect(id('member-bar-groceries').querySelector('[aria-hidden="true"]')).toBeTruthy();
    expect(id('member-card-c1').querySelectorAll('img').length).toBeGreaterThan(0);
    expect(id('member-tx-t1').querySelectorAll('img').length).toBeGreaterThan(0);
    expect(id('member-tx-t1').textContent).toContain('\u2066\u2212$25.00\u2069');
  });

  it('that did not load has Try again and a way out', async () => {
    const router = await mount(
      <MemberView
        model={member(() => {
          throw problem('INTERNAL');
        })}
      />,
    );
    expect(id('member-retry')).toBeTruthy();
    router.push('/funder/member');
    await press('member-leave');
    expect(router.history).toEqual(['/funder/family']);
  });
});

const household = {
  members: [{ partyId: 'p1', displayName: 'Dana Levi', membershipStatus: 'active', balances: [usd('1000')] }],
  invites: [{ inviteId: 'i1', memberName: 'Eli Cohen', planCode: 'family' }],
};

describe('people in the family and on the bill (T-1955)', () => {
  it('each is an avatar and a name', async () => {
    const family = createFamilyModel({ funder: { household: async () => household, resend: async () => undefined }, router: memoryRouter() } as unknown as Deps<typeof createFamilyModel>);
    await mount(<FamilyView model={family} />);
    expect(id('family-person-p1-avatar').textContent).toBe('D');
    expect(id('family-person-i1-avatar').textContent).toBe('E');
    cleanup();
    const rows = { items: [{ id: 'm1', role: 'funder', memberName: 'Noa', planCode: 'family', price: usd('1200'), status: 'active' }] };
    const billing = createBillingModel({ funder: { memberships: async () => rows }, newKey: () => 'k' } as unknown as Deps<typeof createBillingModel>);
    await mount(<BillingView model={billing} />);
    expect(id('billing-person-m1-avatar').textContent).toBe('N');
  });
});

describe('a balance on a narrow phone with large text (T-1955)', () => {
  it.each([
    [320, 2, true],
    [390, 1, false],
  ] as const)('%i wide, text x%i: it is made to fit, never broken inside the number (smaller: %s)', async (width, fontScale, smaller) => {
    Object.assign(phone, { width, fontScale });
    const rich = { ...household, members: [{ ...household.members[0]!, balances: [usd('123456')] }] };
    const family = createFamilyModel({ funder: { household: async () => rich, resend: async () => undefined }, router: memoryRouter() } as unknown as Deps<typeof createFamilyModel>);
    await mount(<FamilyView model={family} />);
    const size = parseFloat(getComputedStyle(screen.getAllByTestId(/^family-balance-/)[0]!).fontSize);
    expect(size < mobileTheme.light.typography.title1.fontSize).toBe(smaller);
    // Small enough for the card's line at that text size.
    if (smaller) expect(size * fontScale * '$1,234.56'.length * 0.55).toBeLessThanOrEqual(width - 2 * mobileTheme.light.layout.gutter.mobile - 2 * mobileTheme.light.space[4]);
  });
});

describe('plans (T-1955)', () => {
  const plan = (planCode: string) => ({ planCode, name: planCode, price: usd('12000'), monthlyPrice: usd('1000'), termMonths: 12, entitlements: {} });
  const model = () =>
    createPlansModel({ funder: { plans: async () => ({ items: [plan('solo'), plan('duo')] }) }, kyc: { status: async () => ({ approvedTier: 'T1', status: 'approved' }) }, sheet: { present: async () => 'completed' }, router: memoryRouter() } as unknown as Deps<typeof createPlansModel>);

  it('one plan is chosen and spoken as selected, under the same names', async () => {
    await mount(<FunderPlansView model={model()} />);
    const state = () => ['solo', 'duo'].map((p) => [id(`funder-choose-${p}`).getAttribute('aria-label'), id(`funder-choose-${p}`).getAttribute('aria-pressed')]);
    expect(state()).toEqual([
      [COPY.en['funder.plan.chosen'], 'true'],
      [COPY.en['funder.plan.choose'], 'false'],
    ]);
    await press('funder-choose-duo');
    expect(state().map((s) => s[1])).toEqual(['false', 'true']);
  });

  it('the market is one choice of two, spoken as checked', async () => {
    await mount(<FunderPlansView model={model()} />);
    expect(id('funder-market-US').getAttribute('role')).toBe('radio');
    expect(id('funder-market-US').getAttribute('aria-checked')).toBe('true');
    expect(id('funder-market-IL').getAttribute('aria-label')).toBe(COPY.en['funder.market.IL']);
    await press('funder-market-IL');
    expect(id('funder-market-IL').getAttribute('aria-checked')).toBe('true');
  });
});
