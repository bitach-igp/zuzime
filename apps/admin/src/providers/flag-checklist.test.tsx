// T-2273 (TST-ADM-002): the switch-on checklist is informational in local, preview and staging, and holds a flip everywhere else. The page runs
// over the http data layer and a small stand-in for the API's flag operations, so the way from the button to the API is the real one.
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { httpAdminData } from '../data/http.ts';
import type { AdminActor, AdminData } from '../data/types.ts';
import { CHECKLIST_INFO_COPY, checklistEnforced, evaluateFlip, gatesFor } from './release-gates.ts';

const KEY = 'wallet.enabled';
const FIRST: AdminActor = { subject: 'staff-1', roles: ['admin'] };
const SECOND: AdminActor = { subject: 'staff-2', roles: ['admin'] };
const INFORMATIONAL = ['local', 'preview', 'staging'];
const ENFORCED = ['production', 'prod', 'Staging', 'staging ', 'toString', '', undefined];

let environment: string | undefined;
let actor: AdminActor;
let stepUp: string | undefined;
let data: AdminData;
let state: { value: boolean; pending?: { to: boolean; by: string } };

vi.mock('../config.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getConfig: () => ({ ADMIN_ENVIRONMENT: environment, ADMIN_DATA: 'memory' }) }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => actor }));

const refusal = (status: number, code: string) => Response.json({ type: 'about:blank', title: code, status, code, detail: code }, { status, headers: { 'content-type': 'application/problem+json' } });
const approval = (status: string) => ({ id: 'req-1', kind: 'flag_flip', subject: KEY, status, approvals: 1, requestedBy: state.pending?.by, expiresAt: '2026-12-31T09:00:00Z', payload: { key: KEY, to: state.pending?.to } });

/** The API's flag operations: a step-up on both writes, and a second person on the approval. */
const api = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const path = new URL(req.url).pathname;
  if (path === '/v1/admin/flags') return Response.json({ items: [{ key: KEY, value: state.value, default: false, owner: 'o', gates: 'g', money: true, ...(state.pending ? { pendingFlip: approval('awaiting_second_approval') } : {}) }] });
  if (!req.headers.get('x-step-up')) return refusal(401, 'STEP_UP_REQUIRED');
  if (path === `/v1/admin/flags/${KEY}/flips`) {
    state.pending = { to: ((await req.json()) as { to: boolean }).to, by: actor.subject };
    return Response.json(approval('awaiting_second_approval'), { status: 201 });
  }
  if (path === '/v1/admin/flag-flips/req-1/approve' && state.pending) {
    if (state.pending.by === actor.subject) return refusal(409, 'IDEMPOTENCY_CONFLICT');
    state = { value: state.pending.to };
    return Response.json({ ...approval('approved'), requestedBy: 'staff-1', payload: {} });
  }
  return refusal(404, 'NOT_FOUND');
}) as typeof fetch;

const page = async (): Promise<string> => {
  const { default: FlagPage } = await import('../../app/providers/[key]/page.tsx');
  return renderToStaticMarkup(await FlagPage({ params: Promise.resolve({ key: KEY }), searchParams: Promise.resolve({}) }));
};
/** The opening tag of the button with these words. */
const button = (html: string, words: string): string | undefined => [...html.matchAll(/(<button[^>]*>)([^<]*)<\/button>/g)].find((m) => m[2] === words)?.[1];
const post = async (body: Record<string, string>): Promise<Response> => {
  const { POST } = await import('../../app/providers/[key]/flip/route.ts');
  return POST(new Request('https://admin.example/x', { method: 'POST', body: new URLSearchParams(body), headers: { 'x-zuz-step-up-prompt': '1' } }), { params: Promise.resolve({ key: KEY }) });
};

beforeEach(() => {
  environment = 'staging';
  actor = FIRST;
  stepUp = 'su-token';
  state = { value: false };
  data = httpAdminData({ apis: { IL: 'https://api.example/v1' }, signer: { sign: async () => 'token' }, actor: async () => actor, stepUpToken: async () => stepUp, fetch: api });
});

describe('where the checklist holds a flip (T-2273)', () => {
  it('is informational in local, preview and staging only; any other value holds', () => {
    for (const e of INFORMATIONAL) expect(checklistEnforced(e), e).toBe(false);
    for (const e of ENFORCED) expect(checklistEnforced(e), String(e)).toBe(true);
  });

  it('an informational checklist misses nothing, and still needs two different approvers', () => {
    expect(evaluateFlip(KEY, [], ['a', 'a'], true, false)).toMatchObject({ gatesComplete: true, missing: [], approvals: 1, ready: false });
    expect(evaluateFlip(KEY, [], ['a', 'b'], true, false)).toMatchObject({ ready: true });
    expect(evaluateFlip(KEY, [], ['a', 'b'])).toMatchObject({ gatesComplete: false, ready: false });
  });
});

describe('the flag page', () => {
  it.each(INFORMATIONAL)('in %s says the checklist is information, offers no tick and leaves both flip buttons open', async (e) => {
    environment = e;
    const off = await page();
    expect(off).toContain(CHECKLIST_INFO_COPY);
    for (const g of gatesFor(KEY)) expect(off).toContain(g.label);
    expect(off).not.toContain('aria-pressed');
    expect(off).not.toContain(`/providers/${KEY}/gate`);
    expect(off).not.toContain('Missing gates');
    expect(button(off, 'Propose turning on')).not.toContain('disabled');
    expect(button(off, `Turn ${KEY} off now`)).toContain('disabled'); // an off flag has nothing to switch off
    state.pending = { to: true, by: SECOND.subject };
    expect(button(await page(), 'Approve and apply')).not.toContain('disabled');
  });

  it.each(['production', 'elsewhere', undefined])('in %s keeps the ticks and holds both flip buttons until the checklist is complete', async (e) => {
    environment = e;
    const off = await page();
    expect(off).not.toContain(CHECKLIST_INFO_COPY);
    expect(off.match(/aria-pressed="false"/g)).toHaveLength(gatesFor(KEY).length);
    expect(off).toContain(`Missing gates: ${gatesFor(KEY).map((g) => g.id).join(', ')}`);
    expect(button(off, 'Propose turning on')).toContain('disabled');
    state.pending = { to: true, by: SECOND.subject };
    expect(button(await page(), 'Approve and apply')).toContain('disabled');
  });

  it('the flag list says which rule applies', async () => {
    const list = async () => renderToStaticMarkup(await (await import('../../app/providers/page.tsx')).default());
    data = { ...data, listBindings: async () => [], auditLog: async () => [] };
    expect(await list()).toContain(CHECKLIST_INFO_COPY);
    environment = 'production';
    const prod = await list();
    expect(prod).toContain('only when every release gate is ticked and two admins approve');
    expect(prod).not.toContain(CHECKLIST_INFO_COPY);
  });
});

describe('a flip in staging, from the page to the API', () => {
  it('one admin proposes, after a step-up, and a different one approves', async () => {
    stepUp = undefined;
    const asked = await post({ action: 'propose', to: 'true' });
    expect([asked.status, ((await asked.json()) as { code: string }).code]).toEqual([401, 'STEP_UP_REQUIRED']);
    expect(state).toEqual({ value: false });

    stepUp = 'su-token';
    expect((await post({ action: 'propose', to: 'true' })).status).toBe(303); // the prompt's one replay of the same form
    const own = await page();
    expect(own).toContain('You proposed this. A different admin must give the second approval.');
    expect(button(own, 'Approve and apply')).toBeUndefined();
    expect((await post({ action: 'approve' })).status).toBe(409);
    expect(state.value).toBe(false);

    actor = SECOND;
    expect(button(await page(), 'Approve and apply')).not.toContain('disabled');
    stepUp = undefined;
    expect((await post({ action: 'approve' })).status).toBe(401);
    expect(state.value).toBe(false);
    stepUp = 'su-token';
    expect((await post({ action: 'approve' })).status).toBe(303);
    expect(state).toEqual({ value: true });
    const on = await page();
    expect(button(on, 'Propose turning off')).not.toContain('disabled');
    expect(button(on, `Turn ${KEY} off now`)).not.toContain('disabled');
  });
});

describe('the seeded data of a local or preview console', () => {
  const now = new Date('2026-12-29T09:00:00Z');
  it.each([
    ['local', true],
    ['preview', true],
    ['elsewhere', false],
  ])('in %s follows the page: a flip with no ticks goes through = %s', async (e, through) => {
    environment = e;
    vi.resetModules();
    const { getAdminData } = await vi.importActual<{ getAdminData: () => Promise<AdminData> }>('../data/index.ts');
    const seeded = await getAdminData();
    if (!through) return void (await expect(seeded.proposeFlip(KEY, true, FIRST, now)).rejects.toMatchObject({ code: 'GATES_INCOMPLETE' }));
    await seeded.proposeFlip(KEY, true, FIRST, now);
    await expect(seeded.approveFlip(KEY, FIRST, now)).rejects.toMatchObject({ code: 'SAME_APPROVER' });
    expect(await seeded.approveFlip(KEY, SECOND, now)).toMatchObject({ on: true });
  });
});
