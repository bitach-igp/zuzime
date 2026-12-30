// T-0635 I02 dashboard (TST-INS-017 at the screen): the funnel's three numbers and their whole-percent shares, which
// always add up to 100; balances formatted per locale from bigint, the market's currency first and the other only
// when it holds money; an empty roster reads as a sentence; the next runs and fees due as lines.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ landing: '' }));
vi.mock('next/headers', () => ({ headers: async () => ({ get: (n: string) => (n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? 'access-tok' : null) }) }));
vi.mock('@zuz/tokens/css', () => ({}));

import RootLayout from '../app/layout.tsx';
import { balances, feeLines, flagLinks, funnel, isEmpty, runLines, runText, TILES, type Dashboard } from './dashboard.ts';
import { COPY } from './i18n.ts';
import { encodeLanding } from './session.ts';

const OHR: Dashboard = {
  roster: { invited: 3, verified: 2, active: 5 },
  balances: [{ minor: '1200000', currency: 'ILS' }, { minor: '0', currency: 'USD' }],
  available: [{ minor: '1200000', currency: 'ILS' }, { minor: '0', currency: 'USD' }],
  reserved: [{ minor: '0', currency: 'ILS' }, { minor: '0', currency: 'USD' }],
  upcomingRuns: [{ scheduleId: '0190a0a0-0000-7000-8000-000000000001', name: 'Weekly ₪200', date: '2026-11-06', amount: { minor: '20000', currency: 'ILS' }, memberCount: 5 }],
  feesDue: [{ minor: '45000', currency: 'ILS' }],
};

describe('T-0635 I02 dashboard', () => {
  it('the funnel: 3 / 2 / 5 is 30% / 20% / 50%', () => {
    expect(funnel(OHR)).toEqual({ invited: 3, verified: 2, active: 5, total: 10, percent: { invited: 30, verified: 20, active: 50 } });
  });

  it('whole percents always add up to 100, by largest remainder', () => {
    const thirds = funnel({ ...OHR, roster: { invited: 1, verified: 1, active: 1 } });
    expect(thirds.percent.invited + thirds.percent.verified + thirds.percent.active).toBe(100);
    const skewed = funnel({ ...OHR, roster: { invited: 1, verified: 0, active: 6 } });
    expect(skewed.percent).toEqual({ invited: 14, verified: 0, active: 86 });
    for (let a = 0; a < 12; a++) for (let b = 0; b < 12; b++) for (let c = 1; c < 12; c++) {
      const p = funnel({ ...OHR, roster: { invited: a, verified: b, active: c } }).percent;
      expect(p.invited + p.verified + p.active).toBe(100);
    }
  });

  it("balances: the market's currency first, the other only when it holds money; formatted from bigint", () => {
    expect(balances(OHR, 'IL')).toEqual([{ minor: 1_200_000n, currency: 'ILS' }]);
    expect(balances({ ...OHR, balances: [{ minor: '1200000', currency: 'ILS' }, { minor: '9007199254740993', currency: 'USD' }] }, 'US')).toEqual([
      { minor: 9_007_199_254_740_993n, currency: 'USD' },
      { minor: 1_200_000n, currency: 'ILS' },
    ]);
    expect(feeLines(OHR, 'en')).toEqual(['₪450.00']);
    expect(runLines(OHR, 'en')).toEqual([{ name: 'Weekly ₪200', date: '2026-11-06', amount: '₪200.00', members: 5 }]);
  });

  it('an empty roster reads as a sentence pointing at the import; tiles open the pages every role reads', () => {
    const empty = { ...OHR, roster: { invited: 0, verified: 0, active: 0 } };
    expect(isEmpty(empty)).toBe(true);
    expect(funnel(empty).percent).toEqual({ invited: 0, verified: 0, active: 0 });
    for (const locale of ['en', 'he'] as const) expect(COPY[locale]['dash.empty']).toMatch(/\.$/);
    // Collections and payouts are in the navigation, which shows them only while they are on (T-2305).
    expect(TILES.map((x) => x.href)).toEqual(['/allowances']);
  });
});

describe('who the next runs pay, in words (T-2304, TST-INS-029, REQ-INS-029)', () => {
  const line = (locale: 'en' | 'he', rail?: 'per_diem' | 'ledger') => runText(runLines({ ...OHR, upcomingRuns: [{ ...OHR.upcomingRuns[0]!, ...(rail ? { rail } : {}) }] }, locale)[0]!, locale);

  it('beneficiaries with the count on the per-diem rail; the words of before on the ledger rail or with no rail in the answer', () => {
    expect(line('en', 'per_diem')).toBe('2026-11-06 · Weekly ₪200 · ₪200.00 to 5 beneficiaries');
    expect(line('he', 'per_diem')).toMatch(/5 מוטבים/);
    for (const rail of ['ledger', undefined] as const) {
      expect(line('en', rail)).toBe('2026-11-06 · Weekly ₪200 · ₪200.00 to 5 students');
      expect(line('he', rail)).toMatch(/5 תלמידים/);
    }
  });
});

describe('the links that follow a flag (T-2305, TST-INS-029)', () => {
  const linksFor = async (features: Record<string, boolean>) => (await flagLinks(async () => ({ features }))).map((x) => x.href);

  it('Allowances for either flag; cohorts and collections for institutions.money; payouts for payouts.nium', async () => {
    expect(await linksFor({ 'institutions.perDiemFunding': true })).toEqual(['/allowances']);
    expect(await linksFor({ 'institutions.money': true })).toEqual(['/cohorts', '/allowances', '/collections']);
    expect(await linksFor({ 'payouts.nium': true })).toEqual(['/payouts']);
    expect(await linksFor({ 'institutions.money': true, 'institutions.perDiemFunding': true, 'payouts.nium': true })).toEqual(['/cohorts', '/allowances', '/collections', '/payouts']);
    expect(await linksFor({ 'institutions.money': false, 'institutions.usBanking': true, 'wallet.perDiem': true })).toEqual([]);
  });

  it('an answer that fails, or that does not come, shows none of them and ends the call', async () => {
    expect(await flagLinks(async () => Promise.reject(new Error('down')))).toEqual([]);
    let signal: AbortSignal | undefined;
    expect(await flagLinks((s) => ((signal = s), new Promise(() => {})), 5)).toEqual([]);
    expect(signal?.aborted).toBe(true);
  });

  describe('in the navigation', () => {
    let features: Record<string, boolean> = {};
    let asked: string[] = [];
    const nav = async () => [...renderToStaticMarkup(await RootLayout({ children: null })).matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
    beforeEach(() => {
      asked = [];
      state.landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role: 'staff', paymentReference: 'ZUZ-7M4QX2HD' });
      vi.stubEnv('CONSOLE_ENVIRONMENT', 'local');
      vi.stubEnv('CONSOLE_API_URL', 'http://api.example/v1');
      vi.stubGlobal('fetch', async (url: unknown) => {
        asked.push(new URL(String(url instanceof Request ? url.url : url)).pathname);
        return new Response(JSON.stringify(asked.at(-1)!.endsWith('/capabilities') ? { features, entitlements: {}, membership: null } : { theme: 'system' }), { status: 200 });
      });
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    it('with the new flag alone: Allowances, and no link to collections, payouts or cohorts', async () => {
      features = { 'institutions.perDiemFunding': true };
      expect(await nav()).toEqual(['/', '/roster', '/allowances', '/webhooks', '/team', '/appearance']);
    });

    it('with everything on the links stand in the order of before; signed out there is no navigation and no call', async () => {
      features = { 'institutions.money': true, 'payouts.nium': true };
      expect(await nav()).toEqual(['/', '/roster', '/cohorts', '/allowances', '/collections', '/payouts', '/webhooks', '/team', '/appearance']);
      state.landing = '';
      asked = [];
      expect(await nav()).toEqual([]);
      expect(asked.filter((p) => p.endsWith('/capabilities'))).toEqual([]);
    });
  });
});
