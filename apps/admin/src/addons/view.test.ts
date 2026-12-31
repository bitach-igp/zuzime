// T-1841 (REQ-MKT-001, REQ-ADM-005): the add-on orders pages. What they show each role, what their one route sends, and what they
// say when an answer is lost. The pages and the route run here against the in-memory data.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OrderPage from '../../app/addon-orders/[orderId]/page.tsx';
import { POST } from '../../app/addon-orders/[orderId]/actions/route.ts';
import ListPage from '../../app/addon-orders/page.tsx';
import OpsCasePage from '../../app/ops/[caseId]/page.tsx';
import { StepUpRequiredError } from '../data/http.ts';
import { memoryAdminData } from '../data/memory.ts';
import { AddonResolutionOutcomeUnknownError, AdminDataError, type AddonOrderDetail, type AddonOrderFilter, type AddonOrderPage, type AdminActor, type AdminData } from '../data/types.ts';
import { doneWords, errorWords, openList, orderModel, PROPOSAL_FORMS, refusalCode, settledOnOrder, STATE_WORDS } from './view.ts';

const held = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'fin-1', roles: ['finance'] } as { subject: string; roles: readonly string[] } }));
vi.mock('../config.ts', () => ({ getConfig: () => ({ ADMIN_BASE_URL: 'https://admin.example' }) }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => held.data }));
vi.mock('../ui/actor.ts', async () => ({ currentActor: async () => held.actor, problem: (status: number, code: string) => Response.json({ code }, { status }) }));

const FIN: AdminActor = { subject: 'fin-1', roles: ['finance'] };
const FIN2: AdminActor = { subject: 'fin-2', roles: ['finance'] };
const OPS: AdminActor = { subject: 'ops-1', roles: ['ops'] };
const SUPPORT: AdminActor = { subject: 'sup-1', roles: ['support'] };
const NOW = new Date('2026-12-24T09:00:00Z');
const UNKNOWN = '01932e5a-0000-7000-8000-00000000ad01';
const CASE = '01932e5a-0000-7000-8000-0000000c5004';
const ICCID = '8997201234567890123';
const LPA = 'LPA:1$smdp.example.com$SECRET-MATCHING-ID';
const sold = { orderId: UNKNOWN, market: 'IL' as const, key: 'form-key-1', note: 'On the vendor list', outcome: 'purchased' as const, vendorOrderId: 'V-100', iccid: ICCID, lpa: LPA };

let data: AdminData;
// The pages read the clock themselves, so it is held at NOW: a proposal made here must not expire with the calendar.
afterEach(() => vi.useRealTimers());
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  data = memoryAdminData();
  held.data = data;
  held.actor = FIN;
});
const order = async (by: AdminActor = FIN): Promise<AddonOrderDetail> => (await data.getAddonOrder(UNKNOWN, by))!;
const page = async (by: AdminActor, query: Record<string, string> = {}) => {
  held.actor = by;
  return renderToStaticMarkup(await OrderPage({ params: Promise.resolve({ orderId: UNKNOWN }), searchParams: Promise.resolve(query) }));
};
const OWN_PAGE: Record<string, string> = { 'sec-fetch-site': 'same-origin' };
const submit = async (fields: Record<string, string>, headers: Record<string, string> = {}, from = OWN_PAGE) => {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return POST(new Request('https://admin.example/x', { method: 'POST', body, headers: { ...from, ...headers } }), { params: Promise.resolve({ orderId: UNKNOWN }) });
};
const location = async (fields: Record<string, string>) => (await submit(fields)).headers.get('location');
const proposeFields = { action: 'propose', market: 'IL', key: 'form-key-1', outcome: 'purchased', note: 'On the vendor list', vendorOrderId: 'V-100', iccid: ICCID, lpa: LPA };

describe('the add-on order model', () => {
  it('each state has words', async () => {
    const states = ['created', 'charged', 'fulfilling', 'fulfilled', 'failed', 'refunded'] as const;
    expect(Object.keys(STATE_WORDS).sort()).toEqual([...states].sort());
    const o = await order();
    for (const state of states) {
      expect(STATE_WORDS[state].length).toBeGreaterThan(3);
      expect(orderModel({ ...o, state }, FIN, NOW).facts).toContainEqual({ label: 'State', value: STATE_WORDS[state] });
    }
  });

  it('the forms show for finance only', async () => {
    const o = await order();
    expect(orderModel(o, FIN, NOW).forms.map((f) => f.outcome)).toEqual(['not_purchased', 'purchased']);
    for (const by of [OPS, SUPPORT]) {
      expect(orderModel((await order(by))!, by, NOW).forms).toEqual([]);
      const html = await page(by);
      expect(html).not.toContain('<form');
      expect(html).toContain('Finance settles this order');
    }
    expect((await page(FIN)).match(/<form/g)).toHaveLength(2);
  });

  it('the sold form asks for the vendor’s order id', async () => {
    const [refund, was] = PROPOSAL_FORMS;
    expect(refund).toMatchObject({ outcome: 'not_purchased', title: 'The vendor did not sell it: refund the member' });
    expect(refund!.fields).toEqual(['note']);
    expect(was).toMatchObject({ outcome: 'purchased', title: 'The vendor sold it' });
    expect(was!.fields).toEqual(['vendorOrderId', 'iccid', 'lpa', 'note']);
    const html = await page(FIN);
    expect(html).toMatch(/<input[^>]*name="vendorOrderId"/);
    const lpa = /<input[^>]*name="lpa"[^>]*>/.exec(html)![0];
    expect(lpa).toContain('type="password"');
    expect(lpa).toContain('autoComplete="off"');
    expect(lpa).not.toContain('value=');
  });

  it('the proposer sees no approve button, and another finance member sees the proposal with Approve and Reject', async () => {
    const made = await data.proposeAddonResolution(sold, FIN, NOW);
    const mine = orderModel(await order(), FIN, NOW);
    expect(mine.proposal).toMatchObject({ canDecide: false, waiting: 'You proposed this. A different finance member decides it.' });
    expect(mine.forms).toEqual([]);
    const own = await page(FIN);
    expect(own).toContain('A different finance member decides it');
    expect(own).not.toContain('<form');

    const theirs = orderModel(await order(FIN2), FIN2, NOW);
    expect(theirs.proposal).toMatchObject({ id: made.id, canDecide: true });
    expect(theirs.proposal!.facts.map((f) => f.value)).toEqual(expect.arrayContaining(['The vendor sold it', 'On the vendor list', 'V-100', '•••• 0123', 'fin-1']));
    const html = await page(FIN2);
    expect(html).toContain('>Approve</button>');
    expect(html).toContain('>Reject</button>');
    // Both decisions name the proposal that was read.
    expect(html.match(new RegExp(`name="proposalId" value="${made.id}"`, 'g'))).toHaveLength(2);
    // A staff id compares without regard to letter case.
    expect(orderModel(await order(), { subject: 'FIN-1', roles: ['finance'] }, NOW).proposal!.canDecide).toBe(false);
    expect(await page(OPS)).not.toContain('<form');
    // A proposal whose time is over is decided by nobody.
    expect(orderModel(await order(FIN2), FIN2, new Date('2027-02-01T00:00:00Z')).proposal!.canDecide).toBe(false);
  });

  it('an order that is not in an unknown outcome shows no form', async () => {
    const o = await order();
    for (const other of [{ ...o, state: 'fulfilled' as const }, { ...o, state: 'failed' as const }, { ...o, kind: 'insurance' as const }, { ...o, caseId: undefined }]) {
      const m = orderModel(other, FIN, NOW);
      expect(m.forms).toEqual([]);
    }
    const proposal = { id: 'p', outcome: 'not_purchased' as const, requestedBy: 'fin-9', requestedAt: NOW.toISOString(), expiresAt: '2027-01-01T00:00:00Z' };
    expect(orderModel({ ...o, state: 'fulfilled', proposal }, FIN, NOW).proposal).toMatchObject({ canDecide: false, waiting: expect.stringContaining('nothing to decide') });
  });

  it('an activation code is never in a rendered model', async () => {
    await data.proposeAddonResolution(sold, FIN, NOW);
    const o = await order(FIN2);
    const spiked = { ...o, lpa: LPA, iccid: ICCID, installUrl: LPA, proposal: { ...o.proposal!, lpa: LPA, iccid: ICCID, sealed: LPA }, events: o.events.map((e) => ({ ...e, lpa: LPA })) } as AddonOrderDetail;
    const money = (_k: string, v: unknown) => (typeof v === 'bigint' ? v.toString() : v);
    for (const text of [JSON.stringify(orderModel(spiked, FIN2, NOW)), JSON.stringify(o, money), await page(FIN2)]) {
      expect(text).not.toContain('SECRET-MATCHING-ID');
      expect(text).not.toContain(ICCID);
    }
  });

  it('cost and journal links are for finance, and the member and the case are linked', async () => {
    const m = orderModel(await order(), FIN, NOW);
    const labels = m.facts.map((f) => f.label);
    expect(labels).toEqual(expect.arrayContaining(['Price', 'Credit applied', 'Cost', 'Purchase attempted', 'Charge journal']));
    expect(m.facts.find((f) => f.label === 'Member')!.href).toBe('/customers/01932e5a-0000-7000-8000-000000000001');
    expect(m.facts.find((f) => f.label === 'Case')!.href).toBe(`/ops/${CASE}`);
    expect(m.facts.find((f) => f.label === 'Charge journal')!.href).toMatch(/^\/ledger\//);
    const ops = orderModel(await order(OPS), OPS, NOW);
    // Whatever the answer held, another role's model carries no cost.
    expect(orderModel(await order(FIN), OPS, NOW).facts.map((f) => f.label)).not.toContain('Cost');
    expect(ops.facts.map((f) => f.label)).not.toContain('Cost');
    expect(ops.facts.find((f) => f.label === 'Charge journal')!.href).toBeUndefined();
    expect(ops.events.length).toBeGreaterThan(0);
  });
});

describe('the list', () => {
  const row = (id: string) => ({ id }) as AddonOrderPage['items'][number];
  const reader = (unknownIn: 'IL' | 'US' | 'none') => {
    const asked: AddonOrderFilter[] = [];
    const read = async (filter: AddonOrderFilter) => {
      asked.push(filter);
      const market = filter.market ?? 'IL';
      return { items: filter.state === 'fulfilling' && market !== unknownIn ? [] : [row(market)], market, markets: ['IL', 'US'] as const };
    };
    return { asked, read };
  };

  it('opens on the eSIM orders with no known outcome when there are any, in any market', async () => {
    const il = reader('IL');
    expect((await openList({}, il.read)).filter).toEqual({ state: 'fulfilling', kind: 'esim' });
    const us = reader('US');
    const opened = await openList({}, us.read);
    expect(opened.filter).toEqual({ state: 'fulfilling', kind: 'esim', market: 'US' });
    expect(opened.page.items).toEqual([row('US')]);
    const none = reader('none');
    expect((await openList({}, none.read)).filter).toEqual({});
    expect(none.asked.at(-1)).toEqual({});
  });

  it('asks what the address says once it says anything, the unknown filter values dropped', async () => {
    const r = reader('IL');
    await openList({ state: '' }, r.read);
    await openList({ state: 'failed', kind: 'nope', market: 'US', memberPartyId: UNKNOWN }, r.read);
    expect(r.asked).toEqual([{}, { state: 'failed', market: 'US', memberPartyId: UNKNOWN }]);
  });

  it('shows the state in words with the order, its member and the filters', async () => {
    const html = renderToStaticMarkup(await ListPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain(STATE_WORDS.fulfilling);
    expect(html).toContain(`href="/addon-orders/${UNKNOWN}"`);
    for (const name of ['state', 'kind', 'memberPartyId', 'market']) expect(html).toContain(`name="${name}"`);
    const bad = renderToStaticMarkup(await ListPage({ searchParams: Promise.resolve({ memberPartyId: 'noa' }) }));
    expect(bad).toContain('Enter a whole member id');
    expect(bad).not.toContain('<table');
  });
});

describe('the order page’s actions', () => {
  it('proposes, and a second finance member approves the proposal that was read', async () => {
    expect(await location(proposeFields)).toBe(`/addon-orders/${UNKNOWN}?done=proposed`);
    const id = (await order()).proposal!.id;
    held.actor = FIN2;
    expect(await location({ action: 'approve', market: 'IL', key: 'form-key-2', proposalId: id })).toBe(`/addon-orders/${UNKNOWN}?done=approved_fulfilled`);
    expect((await order()).state).toBe('fulfilled');
  });

  it('refunds on an approved not_purchased, and rejects with a reason', async () => {
    const refund = { action: 'propose', market: 'IL', key: 'form-key-1', outcome: 'not_purchased', note: 'Not on the vendor list' };
    await location(refund);
    held.actor = FIN2;
    expect(await location({ action: 'reject', market: 'IL', key: 'form-key-2', proposalId: (await order()).proposal!.id, reason: 'Look again' })).toBe(`/addon-orders/${UNKNOWN}?done=rejected`);
    held.actor = FIN;
    await location({ ...refund, key: 'form-key-3' });
    held.actor = FIN2;
    expect(await location({ action: 'approve', market: 'IL', key: 'form-key-4', proposalId: (await order()).proposal!.id })).toBe(`/addon-orders/${UNKNOWN}?done=approved_refunded`);
  });

  it('takes a post from this console’s own page only: any other is 403 and nothing is sent', async () => {
    const send = vi.fn(lost);
    held.data = { ...data, proposeAddonResolution: send, approveAddonResolution: send, rejectAddonResolution: send };
    const proposalId = '01932e5a-0000-7000-8000-00000000ab01';
    const posts = [proposeFields, { action: 'approve', market: 'IL', key: 'form-key-2', proposalId }, { action: 'reject', market: 'IL', key: 'form-key-3', proposalId, reason: 'x' }];
    const others: Record<string, string>[] = [{}, { 'sec-fetch-site': 'cross-site', origin: 'https://admin.example' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' }, { origin: 'https://other.example' }, { origin: 'null' }];
    for (const from of others) {
      for (const fields of posts) expect((await submit(fields, {}, from)).status, JSON.stringify(from)).toBe(403);
    }
    expect(send).not.toHaveBeenCalled();
    // A browser that sends no Sec-Fetch-Site is known by its Origin.
    expect((await submit(proposeFields, {}, { origin: 'https://admin.example' })).status).toBe(303);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a failed submit answers a code alone: nothing that was typed travels or is rendered again', async () => {
    held.actor = OPS;
    const res = await submit(proposeFields);
    expect(res.headers.get('location')).toBe(`/addon-orders/${UNKNOWN}?error=FORBIDDEN`);
    expect(await res.text()).toBe('');
    held.actor = FIN;
    await location(proposeFields);
    expect(await location({ ...proposeFields, key: 'form-key-9' })).toBe(`/addon-orders/${UNKNOWN}?error=PROPOSAL_OPEN`);
    for (const query of [{ error: 'INVALID' }, { error: 'PROPOSAL_OPEN' }]) expect(await page(FIN, query)).not.toContain('SECRET-MATCHING-ID');
    for (const bad of [{ key: 'short' }, { market: 'FR' }, { action: 'delete' }, { outcome: 'maybe' }, { action: 'approve', proposalId: 'x' }]) {
      expect(await location({ ...proposeFields, ...bad })).toBe(`/addon-orders/${UNKNOWN}?error=FORM`);
    }
  });

  it('a lost answer reads neither as done nor as not done', async () => {
    held.data = { ...data, proposeAddonResolution: lost, approveAddonResolution: lost, rejectAddonResolution: lost };
    const id = '01932e5a-0000-7000-8000-00000000ab01';
    const cases = [
      [proposeFields, 'propose_unknown'],
      [{ action: 'approve', market: 'IL', key: 'form-key-2', proposalId: id }, 'approve_unknown'],
      [{ action: 'reject', market: 'IL', key: 'form-key-3', proposalId: id, reason: 'x' }, 'reject_unknown'],
    ] as const;
    for (const [fields, code] of cases) {
      expect(await location(fields)).toBe(`/addon-orders/${UNKNOWN}?error=${code}`);
      expect(errorWords(code)).toMatch(/we do not know whether/);
      expect(errorWords(code)).not.toMatch(/nothing (changed|moved|was)/i);
    }
  });

  it('after an approval the answer may refuse, the words leave the order to say what happened', () => {
    for (const code of ['CONFLICT', 'INVALID', 'NOT_FOUND', 'UNAVAILABLE'] as const) {
      const words = errorWords(refusalCode('approve', new AdminDataError(code, 'x')))!;
      expect(words).toContain('Read the order below');
      expect(words).not.toMatch(/nothing changed/i);
    }
    expect(errorWords(refusalCode('approve', new AdminDataError('CONFLICT', 'x', 'decided')))).toContain('changed nothing');
    expect(errorWords('constructor')).toContain('Read the order below');
    expect(doneWords('constructor')).toBeUndefined();
    for (const code of ['proposed', 'proposed_before', 'approved', 'approved_fulfilled', 'approved_refunded', 'approved_failed', 'rejected']) expect(doneWords(code)).toBeTruthy();
    expect(doneWords('approved_failed')).toContain('refund is not posted');
  });

  it('a step-up the API asks for is answered by the prompt, and a plain post goes back to the order', async () => {
    const ask = async (): Promise<never> => Promise.reject(new StepUpRequiredError('again'));
    held.data = { ...data, proposeAddonResolution: ask };
    expect((await submit(proposeFields, { 'x-zuz-step-up-prompt': '1' })).status).toBe(401);
    expect((await submit(proposeFields)).headers.get('location')).toBe(`/addon-orders/${UNKNOWN}?error=STEP_UP_REQUIRED`);
  });

  it('a read with no answer keeps the banner and offers no form', async () => {
    held.data = { ...data, getAddonOrder: async () => Promise.reject(new AdminDataError('UNAVAILABLE', 'x')) };
    const html = await page(FIN, { error: 'approve_unknown' });
    expect(html).toContain('we do not know whether');
    expect(html).toContain('could not be read');
    expect(html).not.toContain('<form');
  });
});

const lost = async (): Promise<never> => Promise.reject(new AddonResolutionOutcomeUnknownError('No answer'));

describe('the ops case of an eSIM order with no known outcome (T-1840)', () => {
  const casePage = async (by: AdminActor) => {
    held.actor = by;
    return renderToStaticMarkup(await OpsCasePage({ params: Promise.resolve({ caseId: CASE }), searchParams: Promise.resolve({}) }));
  };

  it('offers no resolve or dismiss and links to the order', async () => {
    const html = await casePage(OPS);
    expect(html).toContain(`href="/addon-orders/${UNKNOWN}"`);
    expect(html).not.toContain('name="decision"');
    expect(html).not.toContain('Only Zuz ops or finance work cases.');
    expect(html).toContain('Assign to me');
  });

  it('tells a role that reads no orders that ops or finance work cases, and reads no order for it', async () => {
    const read = vi.fn(async (): Promise<never> => Promise.reject(new AdminDataError('FORBIDDEN', 'x')));
    held.data = { ...data, getAddonOrder: read };
    for (const role of ['compliance', 'admin']) {
      const html = await casePage({ subject: 'x-1', roles: [role] });
      expect(html, role).toContain('Only Zuz ops or finance work cases.');
      expect(html, role).not.toContain('Reload');
      expect(html, role).not.toContain('/addon-orders/');
      expect(html, role).not.toContain('name="decision"');
    }
    expect(read).not.toHaveBeenCalled();
    held.data = data;
    expect(await casePage(SUPPORT)).toContain(`href="/addon-orders/${UNKNOWN}"`);
  });

  it('offers them again once the order has an outcome, and not while the order cannot be read', async () => {
    const c = (await data.getOpsCase(CASE))!;
    const o = await order();
    expect(await settledOnOrder(c, async () => o)).toEqual({ orderId: UNKNOWN, unread: false });
    expect(await settledOnOrder(c, async () => ({ ...o, state: 'fulfilled' }))).toBeUndefined();
    expect(await settledOnOrder(c, async () => undefined)).toEqual({ orderId: UNKNOWN, unread: true });
    expect(await settledOnOrder(c, async () => Promise.reject(new AdminDataError('UNAVAILABLE', 'x')))).toEqual({ orderId: UNKNOWN, unread: true });
    expect(await settledOnOrder({ ...c, kind: 'addon_refund_closed' }, async () => o)).toBeUndefined();
    held.data = { ...data, getAddonOrder: async () => ({ ...o, state: 'refunded' as const }) };
    expect(await casePage(OPS)).toContain('name="decision"');
  });
});
