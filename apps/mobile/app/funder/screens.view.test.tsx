// @vitest-environment jsdom
// T-1955: the family and membership screens in the new look, over their real models and a fake API.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as ReactNative from 'react-native';
import { mobileTheme } from '@zuz/tokens';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { ApiProvider, type Api } from '../../src/api.ts';
import { ApiError, type ApiProblem } from '@zuz/sdk';
import { Person } from '../../src/components/Person.tsx';
import { fitFontSize } from '../../src/fit-text.ts';
import { COPY, LocaleProvider, t, type Locale } from '../../src/i18n.ts';
import { memoryRouter, ParamsProvider, RouterProvider } from '../../src/navigation.ts';
import { createFunderInviteModel } from './invite.model.ts';
import { FunderInviteView } from './invite.tsx';
import { createBillingModel } from './billing.model.ts';
import { BillingView } from './billing.tsx';
import { createControlsModel } from './controls.model.ts';
import FunderControlsScreen, { FunderControlsView } from './controls.tsx';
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

// The funder's read of a card as the server answers it (T-1973): these fields and no other, or a problem.
const card = { id: 'c1', status: 'active', last4: '4242', controls: { atm: true, online: true, blockedMccs: [] }, lockedByFunder: [] };
const problem = (code: string) => Object.assign(new Error(code), { code, status: code === 'NOT_FOUND' ? 404 : 500 });
const ownersOnly = async () => {
  throw problem('NOT_FOUND');
};
function controls(answers: (() => unknown)[]) {
  let reads = 0;
  const read = async () => answers[Math.min(reads++, answers.length - 1)]!();
  // As the server answers a funder (T-1973): the funder's read, and NOT_FOUND from the card's own, which is the owner's.
  const cards = { funderControls: read, getCard: ownersOnly, updateControls: async () => card, setStatus: async () => card };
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

describe('a card that did not load is not called unfunded unless the server said so (T-1955)', () => {
  it.each(['FORBIDDEN', 'PROVIDER_UNAVAILABLE', 'FEATURE_OFF', 'VALIDATION_FAILED', 'RATE_LIMITED'])('%s has Try again and a way out, and no empty state', async (code) => {
    const t = controls([
      () => {
        throw problem(code);
      },
    ]);
    await mount(<FunderControlsView model={t.model} />);
    expect(screen.queryByTestId('controls-empty')).toBeNull();
    expect(id('controls-retry')).toBeTruthy();
    expect(id('controls-leave')).toBeTruthy();
  });

  it.each(['en', 'he'] as const)('opened with no card, the server’s "no such route" says nothing about who pays (%s)', async (locale) => {
    const read = async () => {
      throw problem('NOT_FOUND');
    };
    const api = { cards: { funderControls: read, getCard: ownersOnly } } as unknown as Api;
    await mount(
      <ApiProvider value={api}>
        <ParamsProvider value={{}}>
          <FunderControlsScreen />
        </ParamsProvider>
      </ApiProvider>,
      locale,
    );
    expect(screen.queryByTestId('controls-empty')).toBeNull();
    expect(document.body.textContent).not.toContain(COPY[locale]['controls.error.notFound']);
    expect(id('controls-error').textContent).toContain(COPY[locale]['common.error.generic']);
    expect(id('controls-retry')).toBeTruthy();
    expect(id('controls-leave')).toBeTruthy();
  });

  it('opened for a card, the screen reads that card and says it when the server answers NOT_FOUND', async () => {
    const asked: string[] = [];
    const read = async (card: string) => {
      asked.push(card);
      throw problem('NOT_FOUND');
    };
    const api = { cards: { funderControls: read, getCard: ownersOnly } } as unknown as Api;
    await mount(
      <ApiProvider value={api}>
        <ParamsProvider value={{ card: 'c1' }}>
          <FunderControlsScreen />
        </ParamsProvider>
      </ApiProvider>,
    );
    expect(asked).toEqual(['c1']);
    expect(id('controls-empty')).toBeTruthy();
  });
});

describe('invites that did not load (T-1955)', () => {
  const invite = { id: 'i1', memberName: 'Eli Cohen', contact: '•••• 0101', status: 'open' };
  it.each(['en', 'he'] as const)('are not "no invites yet", and Try again reads them (%s)', async (locale) => {
    let reads = 0;
    const invites = async () => {
      if (++reads === 1) throw problem('INTERNAL');
      return { items: [invite] };
    };
    const model = createFunderInviteModel({ funder: { invites }, newKey: () => 'k' } as unknown as Deps<typeof createFunderInviteModel>, 'solo');
    await mount(<FunderInviteView model={model} />, locale);
    expect(id('funder-invite-list').textContent).not.toContain(COPY[locale]['funder.invite.none']);
    expect(id('funder-invite-list').textContent).toContain(COPY[locale]['funder.invite.listFailed']);
    await press('funder-invite-retry');
    expect(reads).toBe(2);
    expect(id('funder-invite-i1').textContent).toContain('Eli Cohen');
    expect(screen.queryByTestId('funder-invite-retry')).toBeNull();
  });
});

describe('a long name or address beside an avatar (T-1955)', () => {
  const long = 'maximiliana.oppenheimer@example.test';
  it.each([
    [320, 2, true],
    [390, 1, false],
  ] as const)('%i wide, text x%i: the words are never broken inside (smaller: %s)', async (width, fontScale, smaller) => {
    Object.assign(phone, { width, fontScale });
    await mount(<Person title={long} subtitle={long} testID="p" />);
    const [title, subtitle] = screen.getAllByText(long) as [HTMLElement, HTMLElement];
    for (const [el, base] of [
      [title, mobileTheme.light.typography.headline.fontSize],
      [subtitle, mobileTheme.light.typography.caption.fontSize],
    ] as const) {
      expect(getComputedStyle(el).overflowWrap).toBe('normal');
      expect(parseFloat(getComputedStyle(el).fontSize) < base).toBe(smaller);
    }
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

  it.each([
    ['en', 'ILS', 'Dana Levi'],
    ['he', 'ILS', 'אלכסנדרה רוזנבלום'],
    ['he', 'USD', 'אלכסנדרה רוזנבלום'],
  ] as const)('%s, %s, %s: the size is the one the helper gives for the card’s line', async (locale, currency, displayName) => {
    Object.assign(phone, { width: 320, fontScale: 2 });
    const rich = { ...household, members: [{ ...household.members[0]!, displayName, balances: [usd('123456'), { currency: 'ILS' as const, minor: '123456789' }] }] };
    const family = createFamilyModel({ funder: { household: async () => rich, resend: async () => undefined }, router: memoryRouter() } as unknown as Deps<typeof createFamilyModel>);
    await mount(<FamilyView model={family} />, locale);
    if (currency === 'ILS') await press('family-currency');
    const balance = screen.getAllByTestId(/^family-balance-/)[0]!;
    const text = balance.textContent!;
    expect(text).toContain(currency === 'ILS' ? '₪' : '$');
    const room = 320 - 2 * mobileTheme.light.layout.gutter.mobile - 2 * mobileTheme.light.space[4];
    const size = parseFloat(getComputedStyle(balance).fontSize);
    expect(size).toBe(fitFontSize({ text, base: mobileTheme.light.typography.title1.fontSize, width: room, fontScale: 2, min: 1 }));
    expect(size).toBeLessThan(mobileTheme.light.typography.title1.fontSize);
    expect(id('family-person-p1').textContent).toContain(displayName);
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

  it.each(['en', 'he'] as const)('the market group is named for the market, not for the screen (%s)', async (locale) => {
    await mount(<FunderPlansView model={model()} />, locale);
    expect(screen.getByRole('radiogroup').getAttribute('aria-label')).toBe(COPY[locale]['funder.market.label']);
    expect(COPY[locale]['funder.market.label']).not.toBe(COPY[locale]['funder.plans.title']);
  });

  it('a market that did not load shows no plans of the other one, holds Continue and has Try again', async () => {
    let down = true;
    const plans = async (market: string) => {
      if (market === 'IL' && down) throw problem('INTERNAL');
      return { items: [plan(market === 'IL' ? 'club-il' : 'solo')] };
    };
    const m = createPlansModel({ funder: { plans }, kyc: { status: async () => ({ approvedTier: 'T1', status: 'approved' }) }, sheet: { present: async () => 'completed' }, router: memoryRouter() } as unknown as Deps<typeof createPlansModel>);
    await mount(<FunderPlansView model={m} />);
    const held = () => id('funder-next').getAttribute('aria-disabled') === 'true';
    expect(held()).toBe(false);
    await press('funder-market-IL');
    expect(screen.queryByTestId('funder-plan-solo')).toBeNull();
    expect(screen.queryByText(COPY.en['funder.plans.none'])).toBeNull();
    expect(id('funder-error')).toBeTruthy();
    expect(held()).toBe(true);
    down = false;
    await press('funder-plans-retry');
    expect(id('funder-plan-club-il')).toBeTruthy();
    expect(held()).toBe(false);
  });

  it('the market control is held while a card is being saved', async () => {
    const m = createPlansModel({ funder: { plans: async () => ({ items: [plan('solo')] }), setupSheet: () => new Promise(() => undefined) }, kyc: { status: async () => ({ approvedTier: 'T1', status: 'approved' }) }, sheet: { present: async () => 'completed' }, router: memoryRouter() } as unknown as Deps<typeof createPlansModel>);
    await mount(<FunderPlansView model={m} />);
    expect(id('funder-market-IL').getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => void m.saveCard());
    expect(id('funder-market-IL').getAttribute('aria-disabled')).toBe('true');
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

describe.each(['en', 'he'] as const)('T-2053 a name that ends in a period is its own run (%s)', (locale) => {
  const run = (v: string) => `\u2068${v}\u2069`;
  const usd = (minor: string) => ({ minor, currency: 'USD' });

  it('on the family screen', async () => {
    const family = createFamilyModel({
      funder: { household: async () => ({ members: [{ partyId: 'p1', displayName: 'Dana E.', membershipStatus: 'active', balances: [usd('0')] }], invites: [{ inviteId: 'i1', memberName: 'Eli C.', planCode: 'family' }] }) },
      router: {},
    } as unknown as Deps<typeof createFamilyModel>);
    await mount(<FamilyView model={family} />, locale);
    await waitFor(() => screen.getByTestId('family-person-p1'));
    expect(screen.getByTestId('family-person-p1').textContent).toContain(run('Dana E.'));
    expect(screen.getByTestId('family-person-i1').textContent).toContain(run('Eli C.'));
    expect(screen.getByTestId('family-person-p1-avatar').textContent).toBe('D');
  });

  it('on the member screen’s title', async () => {
    await mount(<MemberView model={member(() => ({ ...activity, displayName: 'Dana E.' }))} />, locale);
    await waitFor(() => screen.getByTestId('screen-member'));
    expect(screen.getAllByRole('heading')[0]!.textContent).toBe(run('Dana E.'));
  });

  it('on billing, which names the plan and never shows its code', async () => {
    const items = [
      { id: 'm1', role: 'funder', memberName: 'Noa B.', planCode: 'demo-club-us', planName: 'Family Club', status: 'active', price: usd('1200') },
      { id: 'm2', role: 'funder', memberName: 'Ari', planCode: 'demo-club-us', status: 'active', price: usd('1200') },
    ];
    const billing = createBillingModel({ funder: { memberships: async () => ({ items }) }, newKey: () => 'k' } as unknown as Deps<typeof createBillingModel>);
    await mount(<BillingView model={billing} />, locale);
    await waitFor(() => screen.getByTestId('billing-person-m1'));
    const first = screen.getByTestId('billing-person-m1').textContent;
    expect(first).toContain(t('billing.for', locale, { name: run('Noa B.') }));
    expect(first).toContain(t('billing.plan', locale, { plan: run('Family Club') }));
    expect(screen.getByTestId('screen-billing').textContent).not.toContain('demo-club-us');
    expect(screen.getByTestId('billing-person-m2').textContent).toBe(`A${t('billing.for', locale, { name: run('Ari') })}`);
  });
});

describe.each(['en', 'he'] as const)('TST-CRD-009 an inactive card as a funder sees it, %s (T-2138)', (locale) => {
  const withStatus = (status: string) => member(() => ({ ...activity, cards: [{ id: 'c1', last4: '4242', status }] }));

  it('the member screen names it your new card and holds none of its digits', async () => {
    await mount(<MemberView model={withStatus('inactive')} />, locale);
    expect(id('member-card-c1').textContent).toContain(t('card.yourNew', locale));
    expect(document.body.innerHTML).not.toContain('4242');
  });

  it('the controls screen names it your new card and holds none of its digits', async () => {
    await mount(<FunderControlsView model={controls([() => ({ ...card, status: 'inactive' })]).model} />, locale);
    expect(screen.getAllByRole('heading')[0]!.textContent).toBe(t('card.yourNew', locale));
    expect(document.body.innerHTML).not.toContain('4242');
  });

  it('both show the digits of an activated card', async () => {
    await mount(<MemberView model={withStatus('active')} />, locale);
    expect(id('member-card-c1').textContent).toContain(t('member.card', locale, { last4: '4242' }));
    cleanup();
    await mount(<FunderControlsView model={controls([() => card]).model} />, locale);
    expect(screen.getAllByRole('heading')[0]!.textContent).toBe(t('member.card', locale, { last4: '4242' }));
  });
});

describe.each(['en', 'he'] as const)('T-2123 an unfreeze refused in the recovery hold, %s', (locale) => {
  const UNTIL = '2026-12-10T09:00:00Z';

  it('is read out with its end, and the button can be pressed again', async () => {
    const setStatus = async () => {
      throw new ApiError(403, { type: 'about:blank', title: 'RECOVERY_HOLD', status: 403, code: 'RECOVERY_HOLD', restrictedUntil: UNTIL } as ApiProblem);
    };
    const api = { cards: { funderControls: async () => ({ ...card, status: 'frozen' }), setStatus } } as unknown as Api;
    await mount(
      <ApiProvider value={api}>
        <ParamsProvider value={{ card: 'c1' }}>
          <FunderControlsScreen />
        </ParamsProvider>
      </ApiProvider>,
      locale,
    );
    await press('controls-unfreeze');
    const until = new Date(UNTIL).toLocaleString(locale === 'he' ? 'he-IL' : 'en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    expect(id('controls-error').getAttribute('role')).toBe('alert');
    expect(id('controls-error').textContent).toContain(t('common.recoveryHold', locale, { until }));
    expect(id('controls-unfreeze').getAttribute('aria-busy')).not.toBe('true');
    expect(id('controls-unfreeze').getAttribute('aria-disabled')).not.toBe('true');
  });
});
