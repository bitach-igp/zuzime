// @vitest-environment jsdom
// T-1795 (REQ-INS-001, REQ-INS-019): the roster page and the empty dashboard link to the roster import page.
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ roster: vi.fn(), cohorts: vi.fn(), dashboard: vi.fn() }));
const landing = vi.hoisted(() => ({ kind: 'dashboard', institution: { id: 'i1', name: 'Hillel', market: 'US' }, role: 'staff', paymentReference: 'ref' }));

vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('./request.ts', () => ({ requestContext: async () => ({ landing, access: 'a', locale: 'en' }) }));
vi.mock('./session.ts', () => ({ LANDING_HEADER: 'x', decodeLanding: () => landing }));
vi.mock('./config.ts', () => ({ getConfig: () => ({ CONSOLE_API_URL: 'http://api' }) }));
vi.mock('./api.ts', () => ({ institutionApi: () => api, memberApi: vi.fn(), codeOf: () => undefined }));
vi.mock('../app/sign-in/actions.ts', () => ({ signOut: vi.fn() }));
vi.mock('../app/roster/Roster.tsx', () => ({ RosterTable: () => null }));

import Home from '../app/page.tsx';
import { ImportLink } from '../app/roster/ImportLink.tsx';
import RosterPage from '../app/roster/page.tsx';

const links = (c: HTMLElement) => [...c.querySelectorAll('a[href="/roster/import"]')];
const dashboard = (invited: number) => ({
  roster: { invited, verified: 0, active: 0 },
  balances: [],
  upcomingRuns: [],
  feesDue: [],
});
const roster = async () => render(await RosterPage({ searchParams: Promise.resolve({}) })).container;

beforeEach(() => {
  api.cohorts.mockResolvedValue({ items: [] });
});
afterEach(cleanup);

describe('the roster import link (T-1795)', () => {
  it.each([
    ['en', 'Import a roster'],
    ['he', 'ייבוא רשימת תלמידים'],
  ] as const)('is one link to /roster/import with its copy in %s', (locale, copy) => {
    const { container } = render(<ImportLink locale={locale} />);
    expect(container.querySelectorAll('a')).toHaveLength(1);
    expect(links(container).map((a) => a.textContent)).toEqual([copy]);
  });

  it('is on a roster that has rows', async () => {
    api.roster.mockResolvedValue({ items: [{ memberId: 'm1' }] });
    expect(links(await roster())).toHaveLength(1);
  });

  it('is also beside the line of a roster with no rows', async () => {
    api.roster.mockResolvedValue({ items: [] });
    const c = await roster();
    expect(links(c)).toHaveLength(2);
    expect(links(c)[1]?.closest('p')?.textContent).toContain('Nobody matches these filters.');
  });

  it('is in the dashboard empty state', async () => {
    api.dashboard.mockResolvedValue(dashboard(0));
    const c = render(await Home()).container;
    expect(links(c)).toHaveLength(1);
    expect(links(c)[0]?.closest('[data-testid="dash-funnel"]')).toBeTruthy();
  });

  it('is not on a dashboard with students', async () => {
    api.dashboard.mockResolvedValue(dashboard(3));
    expect(links(render(await Home()).container)).toHaveLength(0);
  });
});
