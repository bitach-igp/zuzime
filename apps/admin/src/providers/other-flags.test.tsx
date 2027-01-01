// T-2325 (TST-ADM-002): A07 links every flag of the registry. The ones no port row shows are listed under the table, with the same facts.
import { PORTS } from '@zuz/ports';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import registry from '../../../../config/flags.json' with { type: 'json' };
import { memoryAdminData } from '../data/memory.ts';
import type { AdminActor, AdminData, FlagState } from '../data/types.ts';
import { otherFlagRows, providerRows } from './bindings.ts';
import { gatesFor } from './release-gates.ts';

const ADMIN: AdminActor = { subject: 'staff-1', roles: ['admin'] };
const HEADING = '<h2>Other flags</h2>';
const KEYS = registry.map((f) => f.key);
const PORT_KEYS = new Set(PORTS.flatMap((p) => p.flags));
const OTHER_KEYS = KEYS.filter((k) => !PORT_KEYS.has(k));

let data: AdminData;
vi.mock('../config.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getConfig: () => ({ ADMIN_ENVIRONMENT: 'production', ADMIN_DATA: 'memory' }) }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => ADMIN }));

const render = async (): Promise<string> => renderToStaticMarkup(await (await import('../../app/providers/page.tsx')).default());
const links = (html: string): string[] => [...html.matchAll(/href="\/providers\/([^"]+)"/g)].map((m) => decodeURIComponent(m[1]!));
/** The part of the page between the port table and the recent changes. */
const section = (html: string): string => (html.split(HEADING)[1] ?? '').split('<h2>')[0]!;
/** The table row that links this flag. */
const row = (html: string, key: string): string => section(html).split('<tr>').find((r) => links(r).includes(key)) ?? '';
/** The seeded data with these facts laid over one flag. */
const withFlag = (key: string, over: Partial<FlagState>): void => {
  const mem = data;
  data = { ...mem, listFlags: async () => (await mem.listFlags()).map((f) => (f.key === key ? { ...f, ...over } : f)) };
};

beforeEach(() => {
  data = memoryAdminData();
  vi.stubEnv('ADMIN_ENVIRONMENT', 'production');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** An open proposal to turn the flag off. */
const PENDING: FlagState['pendingFlip'] = { requestId: 'r', to: false, requestedBy: 'staff-2', approvals: ['staff-2'], requestedAt: '2026-12-31T09:00:00Z' };
/** Either mark of an open proposal. */
const MARK = /waiting for (approval|a second admin)/;

describe('the flags no port names, on A07 (T-2325)', () => {
  it('every flag of the registry has a link, and one in the list is in no port row', async () => {
    const html = await render();
    expect(new Set(links(html))).toEqual(new Set(KEYS));
    expect(links(section(html))).toEqual([...OTHER_KEYS].sort());
    for (const k of ['wallet.perDiem', 'institutions.money', 'institutions.perDiemFunding', 'notify.memberMail']) expect(links(section(html)), k).toContain(k);
  });

  it('a row says on or off, the gate count and a pending approval, each for its own flag', async () => {
    const key = 'wallet.perDiem';
    const total = gatesFor(key).length;
    const off = row(await render(), key);
    expect(off).toContain('>off</span>');
    expect(off).toContain(`gates 0/${total}`);
    expect(off).not.toMatch(MARK);

    withFlag(key, { on: true, gatesTicked: [gatesFor(key)[0]!.id, 'no-such-gate'], pendingFlip: PENDING });
    const html = await render();
    expect(row(html, key)).toContain('<span class="tag green">on</span>');
    expect(row(html, key)).toContain(`gates 1/${total}`);
    expect(row(html, key)).toContain('<span class="tag amber">waiting for a second admin</span>');
    expect(row(html, 'institutions.money')).toContain('>off</span>');
    expect(row(html, 'institutions.money')).not.toMatch(MARK);
  });

  it.each([
    ['staging', 'waiting for approval'],
    ['preview', 'waiting for approval'],
    ['production', 'waiting for a second admin'],
  ])('in %s marks an open proposal "%s", in a port row and in the list (T-2342)', async (environment, mark) => {
    vi.stubEnv('ADMIN_ENVIRONMENT', environment);
    const inPortRow = [...PORT_KEYS][0]!;
    withFlag('wallet.perDiem', { pendingFlip: PENDING });
    withFlag(inPortRow, { pendingFlip: PENDING });
    const html = await render();
    const tag = `<span class="tag amber">${mark}</span>`;
    expect(row(html, 'wallet.perDiem')).toContain(tag);
    const ports = html.split(HEADING)[0]!.split('<div>').filter((d) => links(d).includes(inPortRow));
    expect(ports.length).toBeGreaterThan(0);
    for (const line of ports) expect(line).toContain(tag);
  });

  it('the list only links: it has no form and no button', async () => {
    const list = section(await render());
    expect(links(list).length).toBeGreaterThan(0);
    expect(list).not.toMatch(/<(form|button|input)/);
  });

  it('goes by the port rows the page shows: with no binding every flag is in the list', async () => {
    data = { ...data, listBindings: async () => [] };
    expect(links(section(await render()))).toEqual([...KEYS].sort());
  });

  it('with every flag in a port row there is no list', async () => {
    const mem = data;
    data = { ...mem, listFlags: async () => (await mem.listFlags()).filter((f) => PORT_KEYS.has(f.key)) };
    expect(await render()).not.toContain(HEADING);
    const flags = await data.listFlags();
    expect(otherFlagRows(providerRows(await data.listBindings(), flags), flags)).toEqual([]);
  });
});
