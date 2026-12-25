// TST-ESIM-001, TST-AGT-007 (REQ-ESIM-001, REQ-ESIM-003, REQ-AGT-007; T-1870): the assistant's eSIM tool
// answers from the member's fulfilled eSIM orders. It names the last four digits of the ICCID, the expiry and,
// once the usage job has read the eSIM, the data used, left and total and when that was read. Nothing else
// of the stored fulfilment leaves.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import type { AgentPrincipal } from '../mcp/auth.ts';
import { toolByName, type ToolContext } from '../mcp/tools/registry.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { esimUsageFor, leftPct } from './esim-usage.ts';

let db: TestDatabase;

const INSTALL_URL = 'https://esim.example/install?carddata=LPA%3A1%24smdp.example%24ACT-SECRET-1';
const ACTIVATION = 'LPA:1$smdp.example$ACT-SECRET-1';
const READ = { usedMb: 1000, totalMb: 5120, expiresAt: '2026-12-01T00:00:00Z', polledAt: '2026-11-10T08:00:00Z', leftPct: 80 };

let n = 0;
const nextIccid = () => `89972000000${String(++n).padStart(8, '0')}`;

async function order(owner: string, o: { kind?: 'esim' | 'insurance'; state?: string; at?: string; fulfilment?: Record<string, unknown> | null } = {}): Promise<string> {
  const iccid = nextIccid();
  const id = uuidv7();
  const kind = o.kind ?? 'esim';
  const fulfilment = o.fulfilment === null ? null : { iccid, installUrl: INSTALL_URL, lpa: ACTIVATION, ...o.fulfilment };
  await db.query(
    `insert into addons.addon_order (id, idempotency_key, member_party_id, sku, kind, provider, state, cost_minor, price_minor, list_price_minor, currency, fulfilment, market, created_at)
     values ($1, $2, $3, $4, $5, 'simulator', $6, 950, 1199, 1199, 'USD', $7, 'IL', $8)`,
    [id, `k-${id}`, owner, `${kind}:simulator:plan`, kind, o.state ?? 'fulfilled', fulfilment === null ? null : JSON.stringify(fulfilment), o.at ?? '2026-11-01T09:00:00Z'],
  );
  return iccid;
}

const principal = (memberPartyId: string): AgentPrincipal => ({ partyId: memberPartyId, grantId: uuidv7(), clientId: 'c', scopes: ['esim:read'], memberPartyIds: [memberPartyId] });
const ctx = { esimUsage: (partyId: string) => esimUsageFor(db, partyId) } as unknown as ToolContext;
async function answer(memberPartyId: string): Promise<Record<string, unknown>[]> {
  const r = await toolByName('get_esim_usage')!.run(principal(memberPartyId), {}, ctx);
  return (r.data as { esims: Record<string, unknown>[] }).esims;
}

beforeAll(async () => {
  db = await createTestDatabase();
  for (const kind of ['esim', 'insurance']) {
    await db.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, cost_minor, price_minor, currency, synced_at) values ($1, $2, 'simulator', $3, 'Plan', 950, 1199, 'USD', now())`, [`${kind}:simulator:plan`, kind, `${kind}-plan`]);
  }
}, 60_000);
afterAll(async () => db.close());

describe('TST-ESIM-001: what the assistant reads of a member\'s eSIMs (T-1870)', () => {
  it('a fulfilled order that has been read answers its numbers and when they were read', async () => {
    const member = uuidv7();
    const iccid = await order(member, { fulfilment: READ });
    expect(await answer(member)).toEqual([{ iccidLast4: iccid.slice(-4), usedMb: 1000, totalMb: 5120, leftMb: 4120, expiresAt: '2026-12-01T00:00:00.000Z', asOf: '2026-11-10T08:00:00.000Z' }]);
  });

  it('left is never below 0; a usage of 0 is a reading', async () => {
    const member = uuidv7();
    await order(member, { fulfilment: { ...READ, usedMb: 6000 }, at: '2026-11-02T00:00:00Z' });
    await order(member, { fulfilment: { ...READ, usedMb: 0 }, at: '2026-11-01T00:00:00Z' });
    expect(await answer(member)).toMatchObject([{ usedMb: 6000, leftMb: 0 }, { usedMb: 0, leftMb: 5120 }]);
  });

  it('one not read yet answers not_read_yet and no numbers', async () => {
    const member = uuidv7();
    const iccid = await order(member);
    expect(await answer(member)).toEqual([{ iccidLast4: iccid.slice(-4), usage: 'not_read_yet' }]);
  });

  it('lists only the member\'s own fulfilled eSIM orders that hold an ICCID', async () => {
    const member = uuidv7();
    const mine = await order(member, { fulfilment: READ });
    for (const state of ['created', 'charged', 'fulfilling', 'failed', 'refunded']) await order(member, { state, fulfilment: READ });
    await order(member, { kind: 'insurance', fulfilment: READ });
    await order(uuidv7(), { fulfilment: READ });
    await order(member, { fulfilment: null });
    await order(member, { fulfilment: { iccid: undefined } });
    await order(member, { fulfilment: { iccid: null } });
    await order(member, { fulfilment: { iccid: { lpa: ACTIVATION } } });
    expect((await answer(member)).map((e) => e['iccidLast4'])).toEqual([mine.slice(-4)]);
  });

  it('lists the newest 20', async () => {
    const member = uuidv7();
    const iccids: string[] = [];
    // Written oldest last, so neither the insert order nor the id gives the answer's order.
    for (let day = 21; day >= 1; day -= 1) iccids.push(await order(member, { at: `2026-10-${String(day).padStart(2, '0')}T00:00:00Z` }));
    expect((await answer(member)).map((e) => e['iccidLast4'])).toEqual(iccids.slice(0, 20).map((i) => i.slice(-4)));
  });

  it.each([
    ['a usage that is text', { usedMb: '1000' }],
    ['a negative usage', { usedMb: -1 }],
    ['a fraction', { usedMb: 10.5 }],
    ['no usage', { usedMb: null }],
    ['a total that is text', { totalMb: '5120' }],
    ['a negative total', { totalMb: -5 }],
    ['a read time that does not parse', { polledAt: 'yesterday' }],
    ['a read time that is a number', { polledAt: 1_762_000_000_000 }],
  ])('a stored value of the wrong type reads as not read: %s', async (_what, wrong) => {
    const member = uuidv7();
    const iccid = await order(member, { fulfilment: { ...READ, ...wrong } });
    expect(await answer(member)).toEqual([{ iccidLast4: iccid.slice(-4), usage: 'not_read_yet', expiresAt: '2026-12-01T00:00:00.000Z' }]);
  });

  it('an expiry that does not parse is left out; the reading stands', async () => {
    const member = uuidv7();
    const iccid = await order(member, { fulfilment: { ...READ, expiresAt: 'soon' } });
    expect(await answer(member)).toEqual([{ iccidLast4: iccid.slice(-4), usedMb: 1000, totalMb: 5120, leftMb: 4120, asOf: '2026-11-10T08:00:00.000Z' }]);
  });
});

describe('TST-AGT-007: only named fields of a fulfilment reach the assistant (T-1870)', () => {
  it('the read returns the named fields; the answer holds no install link, activation code or full ICCID', async () => {
    const member = uuidv7();
    const iccid = await order(member, { fulfilment: { ...READ, qrCode: 'QR-SECRET-2' } });
    expect(Object.keys((await esimUsageFor(db, member))[0]!).sort()).toEqual(['expiresAt', 'iccid', 'polledAt', 'totalMb', 'usedMb']);
    const r = await toolByName('get_esim_usage')!.run(principal(member), {}, ctx);
    const text = JSON.stringify(r);
    expect(text).toContain(iccid.slice(-4));
    for (const hidden of [INSTALL_URL, ACTIVATION, 'ACT-SECRET-1', 'QR-SECRET-2', iccid]) expect(text).not.toContain(hidden);
  });

  it('a date is answered as a date and nothing else that was stored with it', async () => {
    const member = uuidv7();
    await order(member, { fulfilment: { ...READ, expiresAt: '2026-12-01T00:00:00Z (ACT-SECRET-1)', polledAt: '2026-11-10T08:00:00Z (ACT-SECRET-1)' } });
    expect(JSON.stringify(await answer(member))).not.toContain('ACT-SECRET-1');
  });

  it('the description and the catalogue say what is answered', async () => {
    const { readFileSync } = await import('node:fs');
    const row = readFileSync(new URL('../../../../contracts/mcp-tools.md', import.meta.url), 'utf8').split('\n').find((l) => l.startsWith('| `get_esim_usage`'))!;
    for (const text of [toolByName('get_esim_usage')!.description, row]) expect(text).toMatch(/data used, left and total.*expiry.*when .*read/i);
  });
});

describe('TST-ESIM-002: the part of a data plan that is left, in percent (T-2173)', () => {
  it.each([
    [0, 5120, 100],
    [1000, 5120, 80],
    [4148, 5120, 18],
    [5120, 5120, 0],
    [5121, 5120, 0],
    [6000, 5120, 0],
    [0, 0, 0],
  ])('%i MB used of %i leaves %i percent, never below 0', (usedMb, totalMb, left) => {
    expect(leftPct(usedMb, totalMb)).toBe(left);
  });
});
