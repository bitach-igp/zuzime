// T-2204 (REQ-ADM-003, REQ-ADM-004, REQ-ADM-007): a staff page whose read fails still shows what the last action did. The real
// pages run over the memory binding with one read made to fail; only the data binding and the signed-in actor are faked.
import { money } from '@zuz/domain';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import RiskTierPage from '../../app/customers/[id]/risk-tier/page.tsx';
import CreditLimitsPage from '../../app/institutions/[id]/credit-limits/page.tsx';
import KybPage from '../../app/institutions/[id]/kyb/page.tsx';
import PayoutAccountsPage from '../../app/institutions/[id]/payout-accounts/page.tsx';
import StaffPage from '../../app/institutions/[id]/staff/page.tsx';
import RatesPage from '../../app/rates/page.tsx';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, type AdminActor, type AdminData } from '../data/types.ts';

const session = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'cmp-1', roles: ['compliance'] } as AdminActor }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => session.data }));
vi.mock('./actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => session.actor }));

const YESHIVA = '01932e5a-0000-7000-8000-0000000000f1';
const AT = `/institutions/${YESHIVA}`;

type Query = Record<string, string>;
type Page = (query: Query) => Promise<ReactNode>;
const institution = (page: typeof KybPage): Page => (query) => page({ params: Promise.resolve({ id: YESHIVA }), searchParams: Promise.resolve(query) });

interface Case {
  name: string;
  title: string;
  path: () => string;
  role: string;
  page: Page;
  reads: (keyof AdminData)[];
  outcomes: Query[];
  /** What the memory binding must answer for the working page to show its words. */
  answers?: Partial<AdminData>;
}

let member = '';
const CASES: Case[] = [
  {
    name: 'KYB',
    title: 'KYB',
    path: () => `${AT}/kyb`,
    role: 'compliance',
    page: institution(KybPage),
    reads: ['getInstitution', 'getKyb'],
    outcomes: [{ done: 'decided' }, { error: 'INVALID' }, { error: 'OUTCOME_UNKNOWN' }, { problem: 'status,risk' }, { person: 'name,roles' }, { check: 'kind,result' }, { run: 'identifier,name' }],
  },
  {
    name: 'staff',
    title: 'Staff',
    path: () => `${AT}/staff`,
    role: 'admin',
    page: institution(StaffPage),
    reads: ['getInstitution'],
    outcomes: [{ done: 'removed' }, { done: 'sso_unlinked', sessions: '2' }, { error: 'LAST_ADMIN' }, { error: 'REMOVE_UNKNOWN' }, { problem: 'reason' }],
  },
  {
    name: 'payout accounts',
    title: 'Payout accounts',
    path: () => `${AT}/payout-accounts`,
    role: 'compliance',
    page: institution(PayoutAccountsPage),
    reads: ['getInstitution', 'listPayoutAccounts'],
    outcomes: [{ done: 'recorded' }, { error: 'INVALID' }, { error: 'RECORD_UNKNOWN' }, { problem: 'iban,holder' }],
  },
  {
    name: 'credit limits',
    title: 'Credit limits',
    path: () => `${AT}/credit-limits`,
    role: 'admin',
    page: institution(CreditLimitsPage),
    reads: ['getInstitution', 'listCreditLimits'],
    // The propose form, where the working page puts its problems, stays while the KYB record cannot be read.
    answers: { getKyb: async () => undefined },
    outcomes: [{ done: 'approved' }, { error: 'INVALID' }, { error: 'PROPOSE_UNKNOWN' }, { problem: 'amount,reason' }],
  },
  {
    name: 'risk level',
    title: 'Risk level',
    path: () => `/customers/${member}/risk-tier`,
    role: 'compliance',
    page: (query) => RiskTierPage({ params: Promise.resolve({ id: member }), searchParams: Promise.resolve(query) }),
    reads: ['getCustomer', 'getRiskTier'],
    outcomes: [{ done: 'approved' }, { error: 'APPROVE_CONFLICT' }, { error: 'APPROVE_UNKNOWN' }],
  },
  {
    name: 'rates',
    title: 'Club FX rates',
    path: () => '/rates',
    role: 'finance',
    page: (query) => RatesPage({ searchParams: Promise.resolve(query) }),
    reads: ['listFxRates'],
    outcomes: [{ done: 'approved' }, { error: 'CONFLICT' }, { error: 'OUTCOME_UNKNOWN' }, { problem: 'mid,reason' }],
  },
];

/** Each way a read can fail that leaves the page with nothing to show. */
const FAILURES: [string, () => Error][] = [
  ['not available', () => new AdminDataError('UNAVAILABLE', 'No answer')],
  ['too many requests', () => new AdminDataError('CONFLICT', 'Slow down', 'rate')],
  ['an error that is not the data layer’s own', () => new TypeError('boom')],
];

let data: AdminData;
const failing = (read: keyof AdminData, error: () => unknown): void => {
  session.data = { ...data, [read]: async () => Promise.reject(error()) };
};
const answering = (read: keyof AdminData, value: unknown): void => {
  session.data = { ...data, [read]: async () => value };
};
const render = async (c: Case, query: Query): Promise<string> => renderToStaticMarkup(await c.page(query));
/** The status and alert lines about the action just made, in the order shown. */
const notices = (html: string): string[] => (html.match(/<p class="tag (?:red|green)" role="(?:alert|status)">[^<]*<\/p>|<li class="tag red">[^<]*<\/li>/g) ?? []);
const reloadHref = (c: Case, query: Query): string => `href="${c.path()}?${new URLSearchParams(query).toString().replaceAll('&', '&amp;')}"`;

beforeEach(async () => {
  const memory = memoryAdminData();
  member = (await memory.searchCustomers(''))[0]!.partyId;
  // The risk level page answers only while a member carries a level.
  const limit = { ILS: money(100_000n, 'ILS'), USD: money(30_000n, 'USD') };
  data = {
    ...memory,
    getCustomer: async (id) => ({ ...(await memory.getCustomer(id))!, riskTier: 'new' }),
    getRiskTier: async () => ({ tier: 'new', limits: { new: limit, standard: limit, trusted: limit }, raiseBlockedBy: [] }),
  };
  session.data = data;
});

describe.each(CASES)('the $name page when its read fails (T-2204, TST-ADM-003, TST-ADM-004, TST-ADM-007)', (c) => {
  beforeEach(() => {
    session.actor = { subject: 'staff-1', roles: [c.role] };
    data = { ...data, ...c.answers };
    session.data = data;
  });

  it.each(c.reads.flatMap((read) => FAILURES.map(([how, error]) => ({ read, how, error }))))('$read: $how', async ({ read, error }) => {
    for (const query of c.outcomes) {
      const of = JSON.stringify(query);
      session.data = data;
      const working = await render(c, query);
      expect(working, of).not.toContain('This page could not be read');
      expect(notices(working), of).not.toHaveLength(0);

      failing(read, error);
      const html = await render(c, query);
      expect(notices(html), of).toEqual(notices(working));
      expect(html, of).toContain(`<h1>${c.title}</h1>`);
      expect(html.indexOf('<h1>'), of).toBeLessThan(html.indexOf(notices(html)[0]!));
      expect(html.indexOf(notices(html).at(-1)!), of).toBeLessThan(html.indexOf('could not be read'));
      expect(html, of).toContain('This page could not be read.');
      expect(html, of).toContain(`<a ${reloadHref(c, query)}>Load it again</a>`);
      expect(html, of).not.toMatch(/<(form|input|button|select|textarea)\b/);
    }
  });

  it('offers the reload link with no action in the address, and says nothing about one', async () => {
    failing(c.reads[0]!, FAILURES[0]![1]);
    const html = await render(c, {});
    expect(notices(html)).toEqual([]);
    expect(html).toContain(`<a href="${c.path()}">Load it again</a>`);
  });

  it('lets Next’s own answers from a read through', async () => {
    for (const read of c.reads) {
      failing(read, () => {
        try {
          return redirect('/auth/sign-in');
        } catch (e) {
          return e;
        }
      });
      await expect(render(c, {}), String(read)).rejects.toMatchObject({ digest: expect.stringContaining('NEXT_REDIRECT') });
    }
  });
});

// The rates page words every refusal of its one read as before; every other page leaves these to their own answers.
describe.each(CASES.filter((c) => c.name !== 'rates'))('the $name page keeps the other answers (T-2204, TST-ADM-003, TST-ADM-004, TST-ADM-007)', (c) => {
  beforeEach(() => {
    session.actor = { subject: 'staff-1', roles: [c.role] };
    data = { ...data, ...c.answers };
    session.data = data;
  });

  it.each([
    ['an ended session', new AdminDataError('FORBIDDEN', 'Signed out', 'session')],
    ['not allowed', new AdminDataError('FORBIDDEN', 'Not your role')],
    ['not found', new AdminDataError('NOT_FOUND', 'No such record')],
  ])('%s is not worded as a page that could not be read', async (_how, error) => {
    for (const read of c.reads) {
      failing(read, () => error);
      await expect(render(c, { done: 'approved' }), String(read)).rejects.toBe(error);
    }
  });

  it('answers "not found" when there is nothing under that id', async () => {
    // The two lists answer with an empty list, never with "nothing".
    for (const read of c.reads.filter((r) => r !== 'listPayoutAccounts' && r !== 'listCreditLimits')) {
      answering(read, undefined);
      await expect(render(c, {}), String(read)).rejects.toMatchObject({ digest: expect.stringContaining('404') });
    }
  });
});

describe('the rates page keeps its answer to a refused read (T-2204, TST-ADM-003)', () => {
  it.each([
    ['an ended session', new AdminDataError('FORBIDDEN', 'Signed out', 'session')],
    ['not allowed', new AdminDataError('FORBIDDEN', 'Not your role')],
  ])('%s still shows what the last action did', async (_how, error) => {
    session.actor = { subject: 'staff-1', roles: ['finance'] };
    failing('listFxRates', () => error);
    const html = await render(CASES.find((x) => x.name === 'rates')!, { error: 'OUTCOME_UNKNOWN' });
    expect(notices(html)).toHaveLength(1);
    expect(html).toContain('could not be read');
    expect(html).not.toContain('<form');
  });
});

describe('a page with nothing to show (T-2204, TST-ADM-004)', () => {
  it('is told apart from a page that could not be read', async () => {
    session.actor = { subject: 'staff-1', roles: ['compliance'] };
    const c = CASES.find((x) => x.name === 'payout accounts')!;
    answering('listPayoutAccounts', []);
    const empty = await render(c, {});
    expect(empty).not.toContain('This page could not be read');
    expect(empty).toContain('<form');
  });
});
