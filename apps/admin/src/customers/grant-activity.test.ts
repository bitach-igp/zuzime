// TST-AGT-009 (T-1879, REQ-AGT-008, REQ-AGT-009): one grant's activity page in the console. Time, tool and outcome of each call,
// in the API's order; the client's name is text; a read that did not answer is never an empty list.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, type AdminData, type CustomerRecord, type GrantCallPage } from '../data/types.ts';
import { EMPTY_WORDS, grantHref, loadGrantActivity } from './grant-activity.ts';

const NOA = '01932e5a-0000-7000-8000-000000000001';
const DOV = '01932e5a-0000-7000-8000-000000000002';

const current = vi.hoisted(() => ({ data: undefined as unknown }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => current.data }));
vi.mock('../ui/actor.ts', () => ({ currentActor: async () => ({ subject: 'cora', roles: ['compliance'] }) }));
afterEach(() => {
  current.data = undefined;
});

/** The in-memory source with the seeded grant altered, and the calls read answered by `read`. */
function source(read?: AdminData['grantActivity'], alter: (g: CustomerRecord['grants'][number]) => void = () => {}) {
  const data = memoryAdminData();
  const asked: unknown[][] = [];
  const out: AdminData = {
    ...data,
    async getCustomer(partyId) {
      const record = await data.getCustomer(partyId);
      for (const g of record?.grants ?? []) alter(g);
      return record;
    },
    async grantActivity(...args) {
      asked.push(args);
      return (read ?? data.grantActivity)(...args);
    },
  };
  return { data: out, asked };
}
const answering = (page: GrantCallPage) => source(async () => page);
const failing = (e: unknown) =>
  source(async () => {
    throw e;
  });

const page: GrantCallPage = {
  items: [
    { tool: 'get_balances', outcome: 'done', at: '2026-10-31T20:00:59.999Z' },
    { tool: 'unknown', outcome: 'refused', at: '2026-10-31T23:30:00.000+02:00' },
    { tool: 'get_esim_usage', outcome: 'limited', at: '2026-10-30T08:05:00.000Z' },
    { tool: 'freeze_card', outcome: 'failed', at: '2026-10-31T09:00:00.000Z' },
  ],
};

describe('the activity model', () => {
  it('keeps the API order, words the time in UTC and each outcome, and calls an unknown name an unknown tool', async () => {
    const loaded = await loadGrantActivity(answering(page).data, NOA, 'grant-1');
    expect(loaded).toEqual({
      kind: 'ok',
      grant: { clientName: 'Trip Planner', state: 'Active', can: ['See balances', 'See eSIM usage'] },
      rows: [
        { at: '2026-10-31 20:00 UTC', tool: 'get_balances', outcome: 'Done' },
        { at: '2026-10-31 21:30 UTC', tool: 'Unknown tool', outcome: 'Refused' },
        { at: '2026-10-30 08:05 UTC', tool: 'get_esim_usage', outcome: 'Too many calls' },
        { at: '2026-10-31 09:00 UTC', tool: 'freeze_card', outcome: 'Failed' },
      ],
    });
  });

  it('words an outcome it does not know as unknown, never as done', async () => {
    const odd = { items: [{ tool: 'get_balances', outcome: 'constructor', at: 'not a time' }] } as unknown as GrantCallPage;
    const loaded = await loadGrantActivity(answering(odd).data, NOA, 'grant-1');
    expect(loaded).toMatchObject({ kind: 'ok', rows: [{ at: 'not a time', tool: 'get_balances', outcome: 'Unknown outcome' }] });
  });

  it('gives a next link only when there is a cursor, and reads the page the link names', async () => {
    const more = answering({ ...page, nextCursor: 'a+b/c=&d' });
    expect(await loadGrantActivity(more.data, NOA, 'grant-1', 'earlier')).toMatchObject({ next: `/customers/${NOA}/grants/grant-1?cursor=a%2Bb%2Fc%3D%26d` });
    expect(more.asked).toEqual([[NOA, 'grant-1', 'earlier']]);
    expect(await loadGrantActivity(answering(page).data, NOA, 'grant-1')).not.toHaveProperty('next');
  });

  it('says when a grant ended', async () => {
    const { data } = source(undefined, (g) => {
      g.revokedAt = '2026-10-31T21:00:00Z';
    });
    expect(await loadGrantActivity(data, NOA, 'grant-1')).toMatchObject({ grant: { state: 'Revoked 2026-10-31' } });
  });

  it('an unknown grant, or another customer’s, is not found and its calls are not asked for', async () => {
    const { data, asked } = source();
    for (const [party, grant] of [
      [NOA, 'grant-nobody'],
      [DOV, 'grant-1'],
      ['01932e5a-0000-7000-8000-0000000000ff', 'grant-1'],
    ] as const) {
      expect(await loadGrantActivity(data, party, grant), `${party} ${grant}`).toEqual({ kind: 'notfound' });
    }
    expect(asked).toEqual([]);
  });

  it('a read that fails or is refused has words and no rows', async () => {
    const grant = { clientName: 'Trip Planner', state: 'Active', can: ['See balances', 'See eSIM usage'] };
    const failed = { kind: 'failed', copy: 'The calls could not be read. Reload the page to try again.' };
    for (const e of [new AdminDataError('UNAVAILABLE', 'x'), new AdminDataError('INVALID', 'x'), new AdminDataError('CONFLICT', 'x', 'rate'), new TypeError('fetch failed')]) {
      expect(await loadGrantActivity(failing(e).data, NOA, 'grant-1'), e.message).toEqual({ ...failed, grant });
    }
    expect(await loadGrantActivity(failing(new AdminDataError('NOT_FOUND', 'x')).data, NOA, 'grant-1')).toEqual({ kind: 'notfound' });
    expect(await loadGrantActivity(failing(new AdminDataError('FORBIDDEN', 'x')).data, NOA, 'grant-1')).toEqual({ kind: 'refused', copy: 'Your role cannot see what an assistant did.', grant });
    expect(await loadGrantActivity(failing(new AdminDataError('FORBIDDEN', 'x', 'session')).data, NOA, 'grant-1')).toEqual({ kind: 'refused', copy: 'Your session has ended. Sign in again.', grant });
  });

  it('a customer read that fails has the same words, and asks for no calls', async () => {
    const { data, asked } = source();
    const broken: AdminData = {
      ...data,
      async getCustomer() {
        throw new TypeError('fetch failed');
      },
    };
    expect(await loadGrantActivity(broken, NOA, 'grant-1')).toEqual({ kind: 'failed', copy: 'The calls could not be read. Reload the page to try again.' });
    expect(asked).toEqual([]);
  });
});

describe('the activity page', () => {
  const render = async (data: AdminData, query: Record<string, string> = {}, grantId = 'grant-1') => {
    current.data = data;
    const { default: Page } = await import('../../app/customers/[id]/grants/[grantId]/page.tsx');
    return renderToStaticMarkup(await Page({ params: Promise.resolve({ id: NOA, grantId }), searchParams: Promise.resolve(query) }));
  };

  it('shows the client’s own words as text, the state, the scopes and a table with a next link', async () => {
    const { data, asked } = source(
      async () => ({ ...page, nextCursor: 'older-1' }),
      (g) => {
        g.clientName = '<img src=x onerror=alert(1)> <a href="https://evil.example">Trip</a>';
      },
    );
    const html = await render(data, { cursor: 'here' });
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; &lt;a href=&quot;https://evil.example&quot;&gt;Trip&lt;/a&gt;');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<a href="https:');
    expect(html).toContain('Active');
    expect(html).toContain('See balances, See eSIM usage');
    expect(html).toContain('<th>Time (UTC)</th><th>Tool</th><th>Outcome</th>');
    expect(html).toContain('<td>2026-10-31 21:30 UTC</td><td>Unknown tool</td><td>Refused</td>');
    expect(html).toContain(`href="/customers/${NOA}/grants/grant-1?cursor=older-1">Next</a>`);
    expect(html).toContain(`href="/customers/${NOA}"`);
    expect(asked).toEqual([[NOA, 'grant-1', 'here']]);
  });

  it('with no calls says so, with no table and no next link', async () => {
    const html = await render(answering({ items: [] }).data);
    expect(EMPTY_WORDS).toBe('No calls in the last 90 days.');
    expect(html).toContain(EMPTY_WORDS);
    expect(html).not.toContain('<table');
    expect(html).not.toContain('>Next<');
  });

  it('a read that did not answer shows words, no table and never the empty state', async () => {
    for (const [e, words] of [
      [new AdminDataError('UNAVAILABLE', 'x'), 'The calls could not be read.'],
      [new AdminDataError('FORBIDDEN', 'x'), 'Your role cannot see what an assistant did.'],
    ] as const) {
      const html = await render(failing(e).data);
      expect(html).toContain(words);
      expect(html).toContain('role="alert"');
      expect(html).not.toContain('<table');
      expect(html).not.toContain(EMPTY_WORDS);
    }
  });

  it('is the not-found page for a grant that is not this customer’s', async () => {
    await expect(render(source().data, {}, 'grant-nobody')).rejects.toMatchObject({ digest: expect.stringContaining('404') });
  });
});

describe('the way there and the demo data', () => {
  it('Customer 360 links every grant it shows, a revoked one included', async () => {
    const data = memoryAdminData();
    const ended = { id: 'grant-9', clientName: 'Old Helper', scopes: ['balances:read'], createdAt: '2026-10-01T00:00:00Z', revokedAt: '2026-10-02T00:00:00Z' };
    current.data = {
      ...data,
      async getCustomer(partyId: string) {
        const record = await data.getCustomer(partyId);
        return record ? { ...record, grants: [...record.grants, ended] } : undefined;
      },
    };
    const { default: Page } = await import('../../app/customers/[id]/page.tsx');
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ id: NOA }) }));
    expect(grantHref(NOA, 'grant-1')).toBe(`/customers/${NOA}/grants/grant-1`);
    for (const id of ['grant-1', 'grant-9']) expect(html).toContain(`href="/customers/${NOA}/grants/${id}"`);
    expect(grantHref('a/b', 'c?d')).toBe('/customers/a%2Fb/grants/c%3Fd');
  });

  it('the in-memory source answers two pages for the seeded grant, newest first', async () => {
    const data = memoryAdminData();
    const first = await data.grantActivity(NOA, 'grant-1');
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toBeDefined();
    const second = await data.grantActivity(NOA, 'grant-1', first.nextCursor);
    expect(second.items.length).toBeGreaterThan(0);
    expect(second).not.toHaveProperty('nextCursor');
    const times = [...first.items, ...second.items].map((c) => c.at);
    expect(times).toEqual([...times].sort().reverse());
    expect(new Set(times).size).toBe(times.length);
    await expect(data.grantActivity(DOV, 'grant-1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(data.grantActivity(NOA, 'grant-nobody')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(data.grantActivity(NOA, 'grant-1', 'made-up')).rejects.toMatchObject({ code: 'INVALID' });
  });
});
