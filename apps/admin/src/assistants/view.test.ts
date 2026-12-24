// The Assistant clients page (T-1875, REQ-AGT-003, REQ-ADM-001, REQ-AUTH-006; TST-AGT-003): the rows and their words, who is
// offered which form, what the route sends and answers, and what the page shows. The route and the page run over the memory
// binding, or the HTTP binding over a fake API; only the binding and the signed-in staff member are swapped.
import { exportJWK, generateKeyPair } from 'jose';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '../../app/assistants/actions/route.ts';
import AssistantsPage from '../../app/assistants/page.tsx';
import { staffSigner } from '../auth/staff-token.ts';
import { httpAdminData } from '../data/http.ts';
import { memoryAdminData } from '../data/memory.ts';
import { AdminDataError, AssistantClientOutcomeUnknownError, type AdminActor, type AdminData, type AssistantClientRow } from '../data/types.ts';
import { STEP_UP_PROMPT_HEADER } from '../ui/step-up-copy.ts';
import { assistantViews, canDecide, doneWords, EMPTY_WORDS, errorWords, loadAssistants, problemWords } from './view.ts';

const h = vi.hoisted(() => ({ data: undefined as unknown, actor: { subject: 'zvi', roles: ['compliance'] } as { subject: string; roles: string[] } }));
vi.mock('../data/index.ts', () => ({ getAdminData: async () => h.data }));
vi.mock('../ui/actor.ts', async (orig) => ({ ...(await orig<Record<string, unknown>>()), currentActor: async () => h.actor }));

const COMPLIANCE: AdminActor = { subject: 'zvi', roles: ['compliance'] };
const ID = 'https://planner.example/client.json';
const NAME = '<img src=x onerror=alert(1)> [click](https://evil.example) <a href="https://evil.example">Planner</a>';
const client = (over: Partial<AssistantClientRow> = {}): AssistantClientRow => ({ clientId: ID, clientName: 'Trip Planner', status: 'active', activeGrants: 3, lastUsedAt: '2026-12-20T10:30:00Z', calls: 12, rateLimited: 2, ...over });
const blocked = client({ clientId: 'https://bad.example/client.json', clientName: 'Bad Bot', status: 'blocked', blockedReason: 'Asked members for codes', activeGrants: 0, calls: 0, rateLimited: 0 });
const dataWith = (items: AssistantClientRow[], over: Partial<AdminData> = {}): AdminData => ({ ...memoryAdminData(), listAssistantClients: async () => items, ...over });
const html = async (sp: Record<string, string> = {}) => renderToStaticMarkup(await AssistantsPage({ searchParams: Promise.resolve(sp) }));

beforeEach(() => {
  h.data = memoryAdminData();
  h.actor = { subject: 'zvi', roles: ['compliance'] };
});

describe('the rows (TST-AGT-003)', () => {
  it('carries the name, the URL, the status, the grants, the last use, the calls and the block reason as words', () => {
    const [a, b] = assistantViews([client(), blocked], COMPLIANCE);
    expect(a).toMatchObject({ clientId: ID, name: 'Trip Planner', status: 'Active', grants: '3 active grants', lastUsed: '2026-12-20 10:30 UTC', calls: '12 calls in the last hour', rateLimited: '2 of them rate-limited' });
    expect(a!.blockedReason).toBeUndefined();
    expect(b).toMatchObject({ status: 'Blocked', grants: 'No active grants', calls: 'No calls in the last hour', rateLimited: 'None rate-limited', blockedReason: 'Asked members for codes' });
    expect(assistantViews([client({ activeGrants: 1, calls: 1, rateLimited: 1, lastUsedAt: undefined })], COMPLIANCE)[0]).toMatchObject({ grants: '1 active grant', calls: '1 call in the last hour', rateLimited: '1 of them rate-limited', lastUsed: 'Never used' });
  });

  it('says what a block and an unblock do, for each count of grants', () => {
    const warning = (over: Partial<AssistantClientRow>) => assistantViews([client(over)], COMPLIANCE)[0]!.form!.warning;
    expect(warning({ activeGrants: 3 })).toBe('Blocking ends all 3 grants of this client at once. Members can connect it again only after it is unblocked.');
    expect(warning({ activeGrants: 1 })).toBe('Blocking ends the 1 grant of this client at once. Members can connect it again only after it is unblocked.');
    expect(warning({ activeGrants: 0 })).toBe('This client has no active grant now. Members can connect it again only after it is unblocked.');
    expect(warning({ status: 'blocked' })).toBe('Unblocking does not give any grant back.');
  });

  it('offers Block on an active client and Unblock on a blocked one, to compliance and admin only', () => {
    for (const roles of [['compliance'], ['admin'], ['support', 'admin']]) {
      expect(canDecide({ subject: 's', roles }), roles.join(',')).toBe(true);
      expect(assistantViews([client(), blocked], { subject: 's', roles }).map((c) => c.form?.action)).toEqual(['block', 'unblock']);
    }
    for (const roles of [[], ['support'], ['ops'], ['finance'], ['Compliance'], ['administrator']]) {
      expect(canDecide({ subject: 's', roles }), roles.join(',')).toBe(false);
      expect(assistantViews([client(), blocked], { subject: 's', roles }).map((c) => c.form)).toEqual([undefined, undefined]);
    }
  });

  it('keeps a name and a URL holding markup and links as the same plain text', () => {
    const url = 'javascript:alert(1)//<script>x</script>';
    expect(assistantViews([client({ clientName: NAME, clientId: url, status: 'blocked', blockedReason: NAME })], COMPLIANCE)[0]).toMatchObject({ name: NAME, clientId: url, blockedReason: NAME });
  });

  it('loads the list, says refused on a 403 or an ended session, and says unavailable when it cannot be read', async () => {
    expect(await loadAssistants(dataWith([client()]), COMPLIANCE)).toMatchObject({ kind: 'ok', clients: [{ name: 'Trip Planner' }] });
    expect(await loadAssistants(dataWith([]), COMPLIANCE)).toEqual({ kind: 'ok', clients: [] });
    const failing = (e: Error) => dataWith([], { listAssistantClients: async () => Promise.reject(e) });
    expect(await loadAssistants(failing(new AdminDataError('FORBIDDEN', 'x')), COMPLIANCE)).toEqual({ kind: 'failed', copy: 'Your role cannot see assistant clients.' });
    expect(await loadAssistants(failing(new AdminDataError('FORBIDDEN', 'x', 'session')), COMPLIANCE)).toEqual({ kind: 'failed', copy: 'Your session has ended. Sign in again.' });
    expect(await loadAssistants(failing(new AdminDataError('UNAVAILABLE', 'x')), COMPLIANCE)).toEqual({ kind: 'failed', copy: 'The assistant clients could not be read. Reload the page to try again.' });
    await expect(loadAssistants(failing(new Error('boom')), COMPLIANCE)).rejects.toThrow('boom');
  });

  it('words each result and error code, and nothing for a code it does not know', () => {
    expect(doneWords('blocked')).toBe('Blocked. Every grant of this client has ended.');
    expect(doneWords('unblocked')).toBe('Unblocked. No grant came back: members connect it again themselves.');
    expect(errorWords('OUTCOME_UNKNOWN')).toBe('There was no clear answer, so the client may or may not have been blocked or unblocked. Check its status in the list before you try again.');
    expect(errorWords('FORBIDDEN')).toBe('Only compliance and admin staff block or unblock a client. Nothing was changed.');
    for (const code of ['SESSION_ENDED', 'NOT_FOUND', 'CONFLICT', 'INVALID', 'UNAVAILABLE', 'RATE_LIMITED', 'STEP_UP_REQUIRED']) expect(errorWords(code), code).toContain('Nothing was changed.');
    for (const problem of ['confirm', 'reason', 'form']) expect(problemWords(problem), problem).toContain('Nothing was sent.');
    for (const unknown of [undefined, 'constructor', 'toString', 'BOGUS']) expect([doneWords(unknown), errorWords(unknown), problemWords(unknown)]).toEqual([undefined, undefined, undefined]);
  });
});

describe('the page (TST-AGT-003)', () => {
  it('says so when no client has registered', async () => {
    h.data = dataWith([]);
    expect(await html()).toContain(EMPTY_WORDS);
  });

  it('shows a client\u2019s own name and URL as text only: no link, image or markup from them', async () => {
    h.data = dataWith([client({ clientName: NAME, clientId: 'https://evil.example/"><b>x</b>' })]);
    const page = await html();
    expect(page).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(page).toContain('https://evil.example/&quot;&gt;&lt;b&gt;x&lt;/b&gt;');
    expect(page).not.toMatch(/<a\b|<img\b|<b>/);
  });

  it('gives each form a required reason, a required confirm tick and an attempt key, and no control that shadows the form\u2019s own action', async () => {
    h.data = dataWith([client(), blocked]);
    const forms = (await html()).match(/<form\b.*?<\/form>/g)!;
    expect(forms).toHaveLength(2);
    for (const f of forms) {
      expect(f).toMatch(/^<form(?=[^>]*method="post")(?=[^>]*action="\/assistants\/actions")[^>]*>/);
      expect(f).toMatch(/<input(?=[^>]*name="reason")(?=[^>]*required)[^>]*>/);
      expect(f).toMatch(/<input(?=[^>]*name="confirm")(?=[^>]*type="checkbox")(?=[^>]*required)[^>]*>/);
      expect(f).toMatch(/name="key" value="[0-9a-f-]{36}"/);
      expect(f).not.toMatch(/name="(action|method)"/);
    }
    expect(forms[0]).toContain('value="block"');
    expect(forms[1]).toContain('value="unblock"');
  });

  it('shows no form to a role that may not decide, and the refused state on a 403', async () => {
    h.data = dataWith([client(), blocked]);
    h.actor = { subject: 's', roles: ['support'] };
    const page = await html();
    expect(page).toContain('Trip Planner');
    expect(page).not.toContain('<form');
    h.data = dataWith([], { listAssistantClients: async () => Promise.reject(new AdminDataError('FORBIDDEN', 'x')) });
    expect(await html()).toContain('Your role cannot see assistant clients.');
  });

  it('keeps the words about the last change when the list cannot be read', async () => {
    h.data = dataWith([], { listAssistantClients: async () => Promise.reject(new AdminDataError('UNAVAILABLE', 'x')) });
    const page = await html({ error: 'OUTCOME_UNKNOWN' });
    expect(page).toContain('may or may not have been blocked or unblocked');
    expect(page).toContain('could not be read');
  });
});

describe('the route (TST-AGT-003)', () => {
  const send = (fields: Record<string, string>, headers: Record<string, string> = {}) => POST(new Request('https://admin.zuz.example/assistants/actions', { method: 'POST', body: new URLSearchParams(fields), headers }), {} as never);
  const good = { decision: 'block', clientId: ID, reason: 'Asked members for codes', confirm: 'yes', key: 'form-key-1' };
  const location = async (fields: Record<string, string>) => (await send(fields)).headers.get('location');
  let sent: unknown[][];
  const spying = (answer: () => Promise<AssistantClientRow>) => {
    sent = [];
    const call = (which: string) => async (input: unknown, by: unknown) => {
      sent.push([which, input, by]);
      return answer();
    };
    h.data = dataWith([], { blockAssistantClient: call('block'), unblockAssistantClient: call('unblock') });
  };

  it('sends nothing without the confirm tick, without a reason, with a reason over 500 characters or with an incomplete form', async () => {
    spying(async () => blocked);
    for (const [over, back] of [
      [{ confirm: '' }, 'problem=confirm'],
      [{ confirm: 'no' }, 'problem=confirm'],
      [{ reason: '' }, 'problem=reason'],
      [{ reason: '   ' }, 'problem=reason'],
      [{ reason: 'x'.repeat(501) }, 'problem=reason'],
      [{ clientId: '' }, 'problem=form'],
      [{ clientId: 'x'.repeat(2049) }, 'problem=form'],
      [{ key: 'short' }, 'problem=form'],
      [{ key: 'k'.repeat(129) }, 'problem=form'],
      [{ decision: 'delete' }, 'problem=form'],
    ] as [Record<string, string>, string][]) expect(await location({ ...good, ...over }), JSON.stringify(over).slice(0, 80)).toBe(`/assistants?${back}`);
    expect(sent).toEqual([]);
  });

  it('sends the client id as listed, the reason and the form key, and answers with a code that holds neither', async () => {
    const long = `https://planner.example/${'p'.repeat(2024)}`;
    spying(async () => blocked);
    expect(await location({ ...good, clientId: long })).toBe('/assistants?done=blocked');
    expect(await location({ ...good, decision: 'unblock', reason: ' Cleared ' })).toBe('/assistants?done=unblocked');
    expect(sent).toEqual([
      ['block', { clientId: long, reason: good.reason, key: 'form-key-1' }, COMPLIANCE],
      ['unblock', { clientId: ID, reason: 'Cleared', key: 'form-key-1' }, COMPLIANCE],
    ]);
  });

  it('words each refusal by its code, and never reports an unknown outcome as done', async () => {
    for (const [thrown, back] of [
      [new AssistantClientOutcomeUnknownError('no answer'), 'error=OUTCOME_UNKNOWN'],
      [new AdminDataError('NOT_FOUND', ID), 'error=NOT_FOUND'],
      [new AdminDataError('FORBIDDEN', 'x'), 'error=FORBIDDEN'],
      [new AdminDataError('FORBIDDEN', 'x', 'session'), 'error=SESSION_ENDED'],
      [new AdminDataError('CONFLICT', 'x', 'rate'), 'error=RATE_LIMITED'],
      [new AdminDataError('INVALID', good.reason), 'error=INVALID'],
    ] as [Error, string][]) {
      spying(async () => Promise.reject(thrown));
      expect(await location(good), back).toBe(`/assistants?${back}`);
    }
    spying(async () => Promise.reject(new Error('boom')));
    await expect(send(good)).rejects.toThrow('boom');
  });

  it('answers STEP_UP_REQUIRED as the prompt expects, and the second send carries the same key with the step-up', async () => {
    const seen: [string | null, string | null][] = [];
    const cookie: { token?: string } = {};
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const fetchImpl: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      seen.push([headers.get('idempotency-key'), headers.get('x-step-up')]);
      if (headers.get('x-step-up') !== 'su_fresh') return Response.json({ type: 'about:blank', title: 'x', status: 401, code: 'STEP_UP_REQUIRED', detail: 'x' }, { status: 401, headers: { 'content-type': 'application/problem+json' } });
      return Response.json({ clientId: ID, clientName: 'Trip Planner', status: 'blocked', activeGrants: 0, calls: 0, rateLimited: 0 });
    };
    h.data = httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1' }, signer: await staffSigner(await exportJWK(privateKey), 'admin-1'), actor: async () => COMPLIANCE, fetch: fetchImpl, stepUpToken: async () => cookie.token });
    const first = await send(good, { [STEP_UP_PROMPT_HEADER]: '1' });
    expect(first.status).toBe(401);
    expect(await first.json()).toMatchObject({ code: 'STEP_UP_REQUIRED' });
    expect((await send(good)).headers.get('location')).toBe('/assistants?error=STEP_UP_REQUIRED');
    cookie.token = 'su_fresh';
    expect((await send(good, { [STEP_UP_PROMPT_HEADER]: '1' })).headers.get('location')).toBe('/assistants?done=blocked');
    expect(seen).toEqual([['form-key-1', ''], ['form-key-1', ''], ['form-key-1', 'su_fresh']]);
  });
});

describe('the memory binding (TST-AGT-003)', () => {
  const NOW = new Date('2026-12-24T09:00:00Z');
  const input = { clientId: ID, reason: 'Asked members for codes', key: 'form-key-1' };

  it('blocks a client and ends its grants, then unblocks it and gives none back, so the demo page works without an API', async () => {
    const data = memoryAdminData();
    const row = async () => (await data.listAssistantClients()).find((c) => c.clientId === ID)!;
    const before = await row();
    expect([before.status, before.activeGrants > 0]).toEqual(['active', true]);
    expect(await data.blockAssistantClient(input, COMPLIANCE, NOW)).toMatchObject({ status: 'blocked', activeGrants: 0, blockedReason: input.reason });
    // A second block answers the client as it is.
    expect((await data.blockAssistantClient({ ...input, reason: 'Again' }, COMPLIANCE, NOW)).blockedReason).toBe(input.reason);
    expect((await data.listAssistantClients('blocked')).map((c) => c.clientId)).toContain(ID);
    expect((await data.listAssistantClients('active')).map((c) => c.clientId)).not.toContain(ID);
    const after = await data.unblockAssistantClient({ ...input, reason: 'Cleared' }, COMPLIANCE, NOW);
    expect([after.status, after.activeGrants, after.blockedReason]).toEqual(['active', 0, undefined]);
    expect(await row()).toEqual(after);
  });

  it('keeps the API\u2019s rules: the role, the key, the reason and a known client', async () => {
    const data = memoryAdminData();
    for (const write of [data.blockAssistantClient, data.unblockAssistantClient]) {
      await expect(write(input, { subject: 's', roles: ['support', 'ops', 'finance'] }, NOW)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(write({ ...input, key: 'short' }, COMPLIANCE, NOW)).rejects.toMatchObject({ code: 'INVALID' });
      await expect(write({ ...input, reason: ' ' }, COMPLIANCE, NOW)).rejects.toMatchObject({ code: 'INVALID' });
      await expect(write({ ...input, clientId: 'https://nobody.example/c.json' }, COMPLIANCE, NOW)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    }
  });
});
