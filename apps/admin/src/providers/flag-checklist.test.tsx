// T-2273 (TST-ADM-002): the switch-on checklist is informational in local, preview and staging, and holds a flip everywhere else. The page runs
// over the http data layer and a small stand-in for the API's flag operations, so the way from the button to the API is the real one.
// T-2296: where it holds, each gate is signed off on the page, and both flip buttons open when every gate is.
import { gateSigned, type GateOutcome } from '@zuz/domain';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { httpAdminData } from '../data/http.ts';
import type { AdminActor, AdminData, GateSignoff } from '../data/types.ts';
import { gateWords } from './flag-errors.ts';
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
let signoffs: GateSignoff[];
let changedAt: string | undefined;
let byKey: Map<string, { asked: string; row: GateSignoff }>;
/** Every sign-off the API took or refused, with its headers. */
let asked: { key: string | null; stepUp: string | null; body: unknown }[];

vi.mock('../config.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), getConfig: () => ({ ADMIN_ENVIRONMENT: environment, ADMIN_DATA: 'memory' }) }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => actor }));

const refusal = (status: number, code: string) => Response.json({ type: 'about:blank', title: code, status, code, detail: code }, { status, headers: { 'content-type': 'application/problem+json' } });
const NAMES: Record<string, string> = { 'staff-1': 'Dana', 'staff-2': 'Avi' };
/** The API's rule (T-2295): what a flip to on still waits for. */
const missing = (to: boolean) => (!to || INFORMATIONAL.includes(environment ?? '') ? [] : gatesFor(KEY).filter((g) => !signoffs.some((s) => s.gate === g.id && gateSigned(g.id, s.outcome))).map((g) => g.id));
const unsigned = (ids: string[]) => Response.json({ type: 'about:blank', title: 'Validation failed', status: 422, code: 'VALIDATION_FAILED', detail: `not signed off (${ids.join(', ')})`, missingGates: ids }, { status: 422, headers: { 'content-type': 'application/problem+json' } });
const approval = (status: string) => ({ id: 'req-1', kind: 'flag_flip', subject: KEY, status, approvals: 1, requestedBy: state.pending?.by, expiresAt: '2026-12-31T09:00:00Z', payload: { key: KEY, to: state.pending?.to } });

/** The API's flag operations: a step-up on every write, a second person on the approval, a key on a sign-off, and the checklist where it holds. */
const api = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input, init);
  const path = new URL(req.url).pathname;
  if (path === '/v1/admin/flags') return Response.json({ items: [{ key: KEY, value: state.value, default: false, owner: 'o', gates: 'g', money: true, signoffs, ...(changedAt ? { changedAt } : {}), ...(state.pending ? { pendingFlip: approval('awaiting_second_approval') } : {}) }] });
  if (path === `/v1/admin/flags/${KEY}/gates`) asked.push({ key: req.headers.get('idempotency-key'), stepUp: req.headers.get('x-step-up'), body: await req.clone().json() });
  if (!req.headers.get('x-step-up')) return refusal(401, 'STEP_UP_REQUIRED');
  if (path === `/v1/admin/flags/${KEY}/flips`) {
    const { to } = (await req.json()) as { to: boolean };
    if (missing(to).length) return unsigned(missing(to));
    state.pending = { to, by: actor.subject };
    return Response.json(approval('awaiting_second_approval'), { status: 201 });
  }
  if (path === '/v1/admin/flag-flips/req-1/approve' && state.pending) {
    if (state.pending.by === actor.subject) return refusal(409, 'IDEMPOTENCY_CONFLICT');
    if (missing(state.pending.to).length) return unsigned(missing(state.pending.to));
    state = { value: state.pending.to };
    signoffs = [];
    return Response.json({ ...approval('approved'), requestedBy: 'staff-1', payload: {} });
  }
  if (path === `/v1/admin/flags/${KEY}/gates`) {
    const b = (await req.json()) as { gate: string; outcome: GateOutcome; note: string };
    const key = req.headers.get('idempotency-key') ?? '';
    const first = byKey.get(key);
    if (first) return first.asked === JSON.stringify(b) ? Response.json(first.row, { status: 201 }) : refusal(409, 'IDEMPOTENCY_CONFLICT');
    const row = { ...b, by: NAMES[actor.subject]!, at: '2026-12-30T09:15:00Z' };
    byKey.set(key, { asked: JSON.stringify(b), row });
    signoffs = [...signoffs.filter((s) => s.gate !== b.gate), row];
    return Response.json(row, { status: 201 });
  }
  return refusal(404, 'NOT_FOUND');
}) as typeof fetch;

const page = async (): Promise<string> => {
  const { default: FlagPage } = await import('../../app/providers/[key]/page.tsx');
  return renderToStaticMarkup(await FlagPage({ params: Promise.resolve({ key: KEY }), searchParams: Promise.resolve({}) }));
};
/** The opening tag of the button with these words. */
const button = (html: string, words: string): string | undefined => [...html.matchAll(/(<button[^>]*>)([^<]*)<\/button>/g)].find((m) => m[2] === words)?.[1];
const post = async (body: Record<string, string>, to: 'flip' | 'gate' | 'kill' = 'flip'): Promise<Response> => {
  const { POST } = to === 'gate' ? await import('../../app/providers/[key]/gate/route.ts') : to === 'kill' ? await import('../../app/providers/[key]/kill/route.ts') : await import('../../app/providers/[key]/flip/route.ts');
  return POST(new Request('https://admin.example/x', { method: 'POST', body: new URLSearchParams(body), headers: { 'x-zuz-step-up-prompt': '1' } }), { params: Promise.resolve({ key: KEY }) });
};

/** The hidden and typed fields of the form that signs, or withdraws, this gate, as the page made them. */
const gateForm = (html: string, gate: string): string => [...html.matchAll(/<form[^>]*action="[^"]*\/gate"[^>]*>.*?<\/form>/gs)].map((m) => m[0]).find((f) => f.includes(`name="gate" value="${gate}"`)) ?? '';
const keyIn = (form: string): string => /name="key" value="([^"]+)"/.exec(form)?.[1] ?? '';
/** Fills in and sends the gate's form from the page as it stands. */
const sign = async (gate: string, outcome: GateOutcome = 'met', note = `Evidence of ${gate}`): Promise<Response> => post({ gate, outcome, note, key: keyIn(gateForm(await page(), gate)) }, 'gate');
const signed = (gate: string, over: Partial<GateSignoff> = {}): GateSignoff => ({ gate, outcome: 'met', note: 'n', by: 'Dana', at: '2026-12-30T09:15:00Z', ...over });
const GATES = gatesFor(KEY).map((g) => g.id);
const label = (gate: string) => gatesFor(KEY).find((g) => g.id === gate)!.label;

beforeEach(() => {
  signoffs = [];
  changedAt = undefined;
  byKey = new Map();
  asked = [];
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
    expect(off).not.toContain('Not signed off yet');
    expect(button(off, 'Propose turning on')).not.toContain('disabled');
    expect(button(off, 'Propose turning off now')).toContain('disabled'); // an off flag has nothing to switch off
    state.pending = { to: true, by: SECOND.subject };
    expect(button(await page(), 'Approve and apply')).not.toContain('disabled');
  });

  it.each(['production', 'elsewhere', undefined])('in %s gives each gate a form and holds both flip buttons until the checklist is complete', async (e) => {
    environment = e;
    const off = await page();
    expect(off).not.toContain(CHECKLIST_INFO_COPY);
    for (const g of gatesFor(KEY)) {
      expect(gateForm(off, g.id), g.id).toContain('Save');
      expect(off).toContain(gateWords(g.id)!.means);
    }
    expect(new Set(GATES.map((g) => keyIn(gateForm(off, g)))).size).toBe(GATES.length); // each form has its own attempt key
    expect(off).toContain('Not signed off yet:');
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
    expect(prod).toContain('only when every gate of its checklist is signed off and two admins approve');
    expect(prod).not.toContain(CHECKLIST_INFO_COPY);
  });

  it('who approves is said as the environment has it, on the list and on the flag page (T-2322)', async () => {
    const list = async () => renderToStaticMarkup(await (await import('../../app/providers/page.tsx')).default());
    data = { ...data, listBindings: async () => [], auditLog: async () => [] };
    const TWO = /two admins|second admin|different admin|2 admins/i;
    for (const e of ['staging', 'preview']) {
      vi.stubEnv('ADMIN_ENVIRONMENT', (environment = e));
      for (const html of [await list(), await page()]) {
        expect(html).toMatch(/the same or another admin approves it, and/i);
        expect(html).toMatch(/proposes (it|the flip in this console),? and the same or another admin approves/);
        expect(html).not.toMatch(TWO);
      }
    }
    vi.stubEnv('ADMIN_ENVIRONMENT', (environment = 'production'));
    for (const html of [await list(), await page()]) {
      expect(html).toMatch(/a second admin approves it/i);
      expect(html).not.toMatch(/the same or another admin/i);
    }
    vi.unstubAllEnvs();
  });
});

describe('when a flag last changed (T-2342)', () => {
  const AT = '2026-11-01T09:00:00Z';
  const WHERE = 'The audit log on the Providers and flags page lists recent flag changes and shows who, by staff id (for a flip, the approver).';
  const line = async (): Promise<string | undefined> => {
    const html = await page();
    expect(html).not.toContain('undefined');
    return /<p class="muted">((?:Last|Never) changed[^<]*)<\/p>/.exec(html)?.[1];
  };

  it('says the time in Israel, and the person when the data names one', async () => {
    const api = data;
    data = { ...api, getFlag: async (key) => ({ ...(await api.getFlag(key))!, lastChangedAt: AT, lastChangedBy: 'staff-2' }) };
    expect(await line()).toBe('Last changed 2026-11-01 11:00 (Israel) by staff-2');
  });

  it.each(['admin', 'compliance'])('with no name in the answer, tells %s where the audit log shows who', async (role) => {
    changedAt = AT;
    actor = { ...FIRST, roles: [role] };
    expect(await line()).toBe(`Last changed 2026-11-01 11:00 (Israel). ${WHERE}`);
  });

  it.each(['support', 'ops', 'finance'])('with no name in the answer, says the time alone to %s', async (role) => {
    changedAt = AT;
    actor = { ...FIRST, roles: [role] };
    expect(await line()).toBe('Last changed 2026-11-01 11:00 (Israel)');
  });

  it('a flag that never changed says so', async () => {
    expect(await line()).toBe('Never changed');
  });
});

describe('the count of an open proposal, by environment (T-2342)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['staging', 'preview'])('in %s says it waits for approval, with no count of two', async (e) => {
    vi.stubEnv('ADMIN_ENVIRONMENT', (environment = e));
    state.pending = { to: true, by: FIRST.subject };
    const html = await page();
    expect(html).toContain('waiting for approval');
    expect(html).not.toMatch(/approvals \d+\/\d+|second admin/);
  });

  it('in production counts the approvals out of two', async () => {
    vi.stubEnv('ADMIN_ENVIRONMENT', (environment = 'production'));
    state.pending = { to: true, by: FIRST.subject };
    const html = await page();
    expect(html).toContain('approvals 1/2');
    expect(html).not.toContain('waiting for approval');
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
    expect(button(on, 'Propose turning off now')).not.toContain('disabled');
  });
});

describe('signing off a gate in a production console (T-2296)', () => {
  beforeEach(() => {
    environment = 'production';
  });

  it('asks for a step-up, and the replay of the same form sends the same key and makes one sign-off', async () => {
    const key = keyIn(gateForm(await page(), 'tests'));
    expect(key.length).toBeGreaterThanOrEqual(8);
    const form = { gate: 'tests', outcome: 'met', note: 'Run 42 on main', key };
    stepUp = undefined;
    const refused = await post(form, 'gate');
    expect([refused.status, ((await refused.json()) as { code: string }).code]).toEqual([401, 'STEP_UP_REQUIRED']);
    expect(signoffs).toEqual([]);
    stepUp = 'su-token';
    const done = await post(form, 'gate');
    expect([done.status, done.headers.get('location')]).toEqual([303, `/providers/${KEY}`]);
    expect((await post(form, 'gate')).status).toBe(303);
    const body = { gate: 'tests', outcome: 'met', note: 'Run 42 on main' };
    expect(asked).toEqual([{ key, stepUp: '', body }, { key, stepUp: 'su-token', body }, { key, stepUp: 'su-token', body }]);
    expect([signoffs.length, byKey.size]).toEqual([1, 1]);
    const other = await post({ ...form, note: 'Another run' }, 'gate');
    expect(other.status).toBe(409);
    expect(((await other.json()) as { detail: string }).detail).toContain('Reload the page');
  });

  it('shows the outcome, the note, the person and the time; a withdrawal shows its reason and gives the form back', async () => {
    await sign('tests', 'met', 'Run 42 on main');
    const html = await page();
    expect(html).toContain('1/10');
    for (const t of ['Done', 'Run 42 on main', 'Dana', '2026-12-30 11:15']) expect(html).toContain(t);
    expect(gateForm(html, 'tests')).toContain('Withdraw');
    expect(gateForm(html, 'tests')).not.toContain('Save');
    actor = SECOND;
    expect((await sign('tests', 'withdrawn', 'Wrong run')).status).toBe(303);
    const after = await page();
    expect(after).toContain('0/10');
    for (const t of ['Withdrawn', 'Wrong run', 'Avi']) expect(after).toContain(t);
    expect(gateForm(after, 'tests')).toContain('Save');
    expect((await sign('tests', 'met', 'Run 43 on main')).status).toBe(303);
    expect(await page()).toContain('Run 43 on main');
    expect(byKey.size).toBe(3); // each page load makes a new attempt
  });

  it('offers "does not apply" for the gates that take it, and no other', async () => {
    const html = await page();
    for (const g of GATES) expect(gateForm(html, g).includes('value="not_applicable"'), g).toBe(gateSigned(g, 'not_applicable'));
  });

  it('refuses a form with no note, an unknown outcome or no key before it reaches the API', async () => {
    const form = { gate: 'tests', outcome: 'met', note: 'n', key: 'attempt-1' };
    for (const bad of [{ ...form, note: '  ' }, { ...form, outcome: 'done' }, { ...form, key: '' }]) expect((await post(bad, 'gate')).status).toBe(422);
    expect(asked).toEqual([]);
  });

  it('opens the proposal and the approval with the last gate, by the rule of @zuz/domain', async () => {
    signoffs = GATES.slice(0, -1).map((g) => signed(g, gateSigned(g, 'not_applicable') ? { outcome: 'not_applicable' } : {}));
    const last = GATES.at(-1)!;
    const before = await page();
    expect(before).toContain('9/10');
    expect(button(before, 'Propose turning on')).toContain('disabled');
    expect(before).toContain(`Not signed off yet: ${label(last)}`);
    await sign(last);
    const open = await page();
    expect(button(open, 'Propose turning on')).not.toContain('disabled');
    expect(open).not.toContain('Not signed off yet');
    // `not_applicable` signs off only the gates that take it.
    signoffs = signoffs.map((s) => (s.gate === last ? { ...s, outcome: 'not_applicable' } : s));
    expect(button(await page(), 'Propose turning on')).toContain('disabled');
  });

  it('one admin proposes and a different one approves; a withdrawal between the two names the gate by its label', async () => {
    const early = await post({ action: 'propose', to: 'true' });
    expect(early.status).toBe(422);
    const problem = (await early.json()) as { code: string; detail: string };
    expect(problem.code).toBe('GATES_INCOMPLETE');
    for (const g of gatesFor(KEY)) expect(problem.detail).toContain(g.label);

    for (const g of GATES) expect((await sign(g)).status, g).toBe(303);
    expect((await post({ action: 'propose', to: 'true' })).status).toBe(303);
    await sign('runbook', 'withdrawn', 'Not practised');
    actor = SECOND;
    const held = await page();
    expect(button(held, 'Approve and apply')).toContain('disabled');
    expect(held).toContain(`Not signed off yet: ${label('runbook')}`);
    const refused = await post({ action: 'approve' });
    expect([refused.status, ((await refused.json()) as { detail: string }).detail]).toEqual([422, `Not signed off yet: ${label('runbook')}`]);
    expect(state).toMatchObject({ value: false, pending: { to: true } });

    await sign('runbook');
    expect(button(await page(), 'Approve and apply')).not.toContain('disabled');
    expect((await post({ action: 'approve' })).status).toBe(303);
    expect(state).toEqual({ value: true });
  });

  it('a flag that is on has no sign-off forms, and its switch-off is a proposal that a second admin approves', async () => {
    state = { value: true };
    const on = await page();
    expect(on).toContain('The checklist starts again when it goes off');
    expect(on).not.toContain(`/providers/${KEY}/gate`);
    expect(on).toContain('A second admin approves it');
    expect(on).not.toContain('One admin.');
    expect(button(on, 'Propose turning off now')).not.toContain('disabled');
    expect((await post({}, 'kill')).status).toBe(303);
    expect(state).toEqual({ value: true, pending: { to: false, by: FIRST.subject } });
    actor = SECOND;
    expect(button(await page(), 'Approve and apply')).not.toContain('disabled');
    expect((await post({ action: 'approve' })).status).toBe(303);
    expect(state).toEqual({ value: false });
  });

  it('shows a note with markup as text', async () => {
    signoffs = [signed('tests', { note: '<img src=x onerror=alert(1)>', by: '<b>Dana</b>' }), signed('security', { outcome: 'withdrawn', note: '<script>x</script>' })];
    const html = await page();
    for (const t of ['<img src=x', '<b>Dana', '<script>']) expect(html).not.toContain(t);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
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
    // T-2322: here the proposer may approve as well.
    expect(await seeded.approveFlip(KEY, FIRST, now)).toMatchObject({ on: true });
  });

  it('keeps a sign-off as the API does: an admin, one per key, the latest counts, and a change of the flag starts the list again', async () => {
    environment = 'elsewhere';
    vi.resetModules();
    const { getAdminData } = await vi.importActual<{ getAdminData: () => Promise<AdminData> }>('../data/index.ts');
    const seeded = await getAdminData();
    const input = { gate: 'tests', outcome: 'met' as GateOutcome, note: 'Run 42' };
    await expect(seeded.signFlagGate(KEY, input, 'attempt-0', { subject: 's', roles: ['support'] }, now)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(seeded.signFlagGate(KEY, { ...input, gate: 'nope' }, 'attempt-0', FIRST, now)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(seeded.signFlagGate(KEY, { ...input, outcome: 'not_applicable' }, 'attempt-0', FIRST, now)).rejects.toMatchObject({ code: 'INVALID' });
    const first = await seeded.signFlagGate(KEY, input, 'attempt-1', FIRST, now);
    expect(await seeded.signFlagGate(KEY, input, 'attempt-1', FIRST, now)).toEqual(first);
    await expect(seeded.signFlagGate(KEY, { ...input, note: 'Run 43' }, 'attempt-1', FIRST, now)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await seeded.getFlag(KEY)).toMatchObject({ signoffs: [first], gatesTicked: ['tests'] });
    await seeded.signFlagGate(KEY, { ...input, outcome: 'withdrawn' }, 'attempt-2', SECOND, now);
    expect((await seeded.getFlag(KEY))?.gatesTicked).toEqual([]);
    for (const g of gatesFor(KEY)) await seeded.signFlagGate(KEY, { ...input, gate: g.id }, `attempt-${g.id}`, FIRST, now);
    await seeded.proposeFlip(KEY, true, FIRST, now);
    expect(await seeded.approveFlip(KEY, SECOND, now)).toMatchObject({ on: true });
    expect(await seeded.killSwitch(KEY, FIRST, now)).toMatchObject({ on: false, signoffs: [], gatesTicked: [] });
  });
});
