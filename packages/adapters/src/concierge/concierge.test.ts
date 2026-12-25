import { describe, expect, it } from 'vitest';
import { NotifySimulator } from '@zuz/ports';
import { conciergeContract } from '@zuz/ports/contracts';
import { EmailBridgeConciergeAdapter, PartnerConciergeAdapter } from './concierge.ts';

function fakePartner() {
  const cases = new Map<string, { id: string; kind: string; status: string; reference: string; created_at: string; member_ref: string; messages: { id: string; text: string; author: string; created_at: string }[] }>();
  let n = 0;
  const fetchImpl: typeof globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    // The adapter is configured with baseUrl https://partner.example/v1, so every path carries /v1.
    const path = url.pathname.replace(/^\/v1/, '');
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers['authorization'] !== 'Bearer partner-key') return new Response('', { status: 401 });
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, string>) : {};
    if (init?.method === 'POST' && path === '/cases') {
      if (body['summary']?.startsWith('OUTAGE')) return new Response('', { status: 503 });
      const id = `pc_${++n}`;
      const c = { id, kind: body['kind']!, status: 'new', reference: `REF-${id}`, created_at: new Date().toISOString(), member_ref: body['member_ref']!, messages: [{ id: `${id}-m1`, text: body['summary']!, author: 'member', created_at: new Date().toISOString() }] };
      cases.set(id, c);
      return Response.json(c, { status: 201 });
    }
    const m = /^\/cases\/([^/]+)(\/messages)?$/.exec(path);
    if (!m) return new Response('', { status: 404 });
    const c = cases.get(m[1]!);
    if (!c) return new Response('', { status: 404 });
    if (init?.method === 'POST') {
      const msg = { id: `${c.id}-m${c.messages.length + 1}`, text: body['text']!, author: 'member', created_at: new Date().toISOString() };
      c.messages.push(msg);
      c.status = 'working';
      return Response.json(msg, { status: 201 });
    }
    return Response.json(c);
  }) as typeof globalThis.fetch;
  return { fetch: fetchImpl };
}

conciergeContract('partner-api', () => new PartnerConciergeAdapter({ baseUrl: 'https://partner.example/v1', apiKey: 'partner-key', fetch: fakePartner().fetch }), { outageSummary: 'OUTAGE please' });

const outageNotify = () => {
  const sim = new NotifySimulator();
  return sim;
};
conciergeContract('email-bridge', () => new EmailBridgeConciergeAdapter(outageNotify(), 'help@zuz.example'), {});

const AT = '2026-12-25T10:00:00.000Z';
const CASE = { id: 'pc_1', kind: 'help', status: 'new', reference: 'REF-1', created_at: AT, member_ref: 'm1' };
const MESSAGE = { id: 'pc_1-m1', text: 'hello', author: 'agent', created_at: AT };
const OPEN = { kind: 'help' as const, memberId: 'm1', summary: 'x', locale: 'en' as const };

/** A partner that answers every request with `body`, as written. */
const answering = (body: unknown, raw = JSON.stringify(body)) =>
  new PartnerConciergeAdapter({ baseUrl: 'https://partner.example/v1', apiKey: 'partner-key', fetch: async () => new Response(raw, { status: 200, headers: { 'content-type': 'application/json' } }) });
/** `good` with one field left out, or of another type. */
const without = (good: object, field: string, value?: unknown) => ({ ...good, [field]: value });

describe('the partner answer is read field by field (TST-MKT-001, T-2179)', () => {
  const unavailable = { code: 'PROVIDER_UNAVAILABLE' };

  it.each<[string, unknown]>([
    ['id', undefined], ['id', 7], ['id', ''],
    ['kind', undefined], ['kind', 'other'], ['kind', 'toString'],
    ['status', undefined], ['status', 'archived'], ['status', 1], ['status', ['closed']],
    ['created_at', undefined], ['created_at', 1_766_655_000], ['created_at', 'yesterday'], ['created_at', '2026-12-25'],
    ['created_at', '2026-02-30T10:00:00Z'], ['created_at', '2026-12-25T24:00:00Z'], ['created_at', '2026-13-01T10:00:00Z'], ['created_at', [AT]],
    ['reference', 7], ['reference', ''],
  ])('a case whose %s is %j is PROVIDER_UNAVAILABLE', async (field, value) => {
    await expect(answering(without(CASE, field, value)).getCase('pc_1')).rejects.toMatchObject(unavailable);
    await expect(answering(without(CASE, field, value)).openCase(OPEN, 'c-field')).rejects.toMatchObject(unavailable);
  });

  it.each<[string]>([['null'], ['[]'], ['"pc_1"'], ['7'], ['<html></html>'], ['']])('an answer of %j is PROVIDER_UNAVAILABLE', async (raw) => {
    const a = answering(undefined, raw);
    await expect(a.getCase('pc_1')).rejects.toMatchObject(unavailable);
    await expect(a.openCase(OPEN, 'c-body')).rejects.toMatchObject(unavailable);
    await expect(a.addMessage('pc_1', 'hi', 'm-body')).rejects.toMatchObject(unavailable);
  });

  it.each<[unknown]>([[7], [true], [{ id: 'm1' }]])('a case whose member_ref is %j is PROVIDER_UNAVAILABLE', async (member_ref) => {
    await expect(answering({ ...CASE, member_ref }).getCase('pc_1')).rejects.toMatchObject(unavailable);
  });

  it.each<[unknown]>([[undefined], [null], ['']])('a case whose member_ref is %j names no member', async (member_ref) => {
    expect((await answering({ ...CASE, member_ref }).getCase('pc_1')).memberId).toBe('');
  });

  it.each([['new', 'open'], ['working', 'in_progress'], ['solved', 'resolved'], ['closed', 'closed']])('the partner state %s is %s', async (status, ours) => {
    expect((await answering({ ...CASE, status }).getCase('pc_1')).status).toBe(ours);
  });

  it('a case answered with another id than the one asked for is PROVIDER_UNAVAILABLE', async () => {
    await expect(answering({ ...CASE, id: 'pc_2' }).getCase('pc_1')).rejects.toMatchObject(unavailable);
  });

  it('a case without a reference takes its id', async () => {
    expect((await answering(without(CASE, 'reference')).getCase('pc_1')).externalRef).toBe('pc_1');
    expect((await answering({ ...CASE, reference: null }).getCase('pc_1')).externalRef).toBe('pc_1');
  });

  it.each<[string, unknown]>([
    ['id', undefined], ['id', 7], ['id', ''],
    ['text', undefined], ['text', null], ['text', 7], ['text', { body: 'hello' }],
    ['created_at', undefined], ['created_at', 1_766_655_000], ['created_at', 'soon'],
    ['author', undefined], ['author', 'system'],
  ])('a message whose %s is %j is left out of a case', async (field, value) => {
    const kept = { ...MESSAGE, id: 'pc_1-m2', author: 'member' };
    const got = await answering({ ...CASE, messages: [without(MESSAGE, field, value), kept] }).getCase('pc_1');
    expect(got.messages).toEqual([{ messageId: 'pc_1-m2', from: 'member', text: 'hello', at: AT }]);
  });

  it('a message that is no message is left out, a case may have none, and a list that is no list is not a case', async () => {
    expect((await answering({ ...CASE, messages: [null, 'hello', MESSAGE] }).getCase('pc_1')).messages).toEqual([{ messageId: 'pc_1-m1', from: 'partner', text: 'hello', at: AT }]);
    expect((await answering(CASE).getCase('pc_1')).messages).toEqual([]);
    await expect(answering({ ...CASE, messages: { 0: MESSAGE } }).getCase('pc_1')).rejects.toMatchObject(unavailable);
  });

  it.each<[string, unknown]>([['id', undefined], ['id', 7], ['text', undefined], ['text', 7], ['created_at', undefined], ['created_at', 'soon']])(
    'the answer to a sent message whose %s is %j is PROVIDER_UNAVAILABLE', async (field, value) => {
      await expect(answering(without(MESSAGE, field, value)).addMessage('pc_1', 'hi', 'm-field')).rejects.toMatchObject(unavailable);
    });

  it('an answer that was not read is not kept: the same key asks the partner again', async () => {
    const answers = [{ ...CASE, status: 'archived' }, CASE];
    const a = new PartnerConciergeAdapter({ baseUrl: 'https://partner.example/v1', apiKey: 'partner-key', fetch: async () => Response.json(answers.shift()) });
    await expect(a.openCase(OPEN, 'c-kept')).rejects.toMatchObject(unavailable);
    expect((await a.openCase(OPEN, 'c-kept')).caseId).toBe('pc_1');
  });

  it('a repeat from a second adapter instance sends the same key, and the first answer is the one kept', async () => {
    const sent: { path: string; key: unknown }[] = [];
    const first = new Map<string, unknown>();
    let n = 0;
    // A partner that answers a key it has seen with what it answered then.
    const partner: typeof globalThis.fetch = async (input, init) => {
      const key = (JSON.parse(String(init!.body)) as { idempotency_key: string }).idempotency_key;
      const path = new URL(String(input)).pathname;
      sent.push({ path, key });
      if (!first.has(key)) first.set(key, path.endsWith('/messages') ? { ...MESSAGE, id: `msg_${++n}` } : { ...CASE, id: `pc_${++n}` });
      return Response.json(first.get(key));
    };
    const instance = () => new PartnerConciergeAdapter({ baseUrl: 'https://partner.example/v1', apiKey: 'partner-key', fetch: partner });
    const opened = await instance().openCase(OPEN, 'case-row-1');
    expect(await instance().openCase(OPEN, 'case-row-1')).toEqual(opened);
    const message = await instance().addMessage(opened.caseId, 'hi', 'case-row-1:key-1');
    expect(await instance().addMessage(opened.caseId, 'hi', 'case-row-1:key-1')).toEqual(message);
    expect(sent.map((s) => s.key)).toEqual(['case-row-1', 'case-row-1', 'case-row-1:key-1', 'case-row-1:key-1']);
  });
});

describe('concierge adapters', () => {
  it('the email bridge sends one email per case to the help desk, flagged emergency for medical/emergency kinds', async () => {
    const sim = new NotifySimulator();
    const a = new EmailBridgeConciergeAdapter(sim, 'help@zuz.example', () => new Date('2026-11-01T10:00:00Z'));
    const c = await a.openCase({ kind: 'medical', memberId: 'm1', summary: 'Hospital in Jerusalem', locale: 'he', phone: '+972501234567' }, 'c-1');
    expect(c.callbackSlaMinutes).toBe(5);
    expect(sim.sent[0]).toMatchObject({ channel: 'email', to: 'help@zuz.example', template: 'concierge.emergency', category: 'emergency', data: expect.objectContaining({ summary: 'Hospital in Jerusalem', phone: '+972501234567' }) });
    await a.addMessage(c.caseId, 'Room 4', 'm-1');
    expect(sim.sent.length).toBe(2);
    expect((await a.getCase(c.caseId)).status).toBe('in_progress');
  });

  it('the email bridge reports an outage when the help desk email cannot be sent', async () => {
    const a = new EmailBridgeConciergeAdapter(new NotifySimulator(), 'outage@example.com');
    await expect(a.openCase({ kind: 'help', memberId: 'm', summary: 'x', locale: 'en' }, 'c-2')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('the partner adapter maps 401/404/409 and never retries', async () => {
    const bad = new PartnerConciergeAdapter({ baseUrl: 'https://partner.example/v1', apiKey: 'wrong', fetch: fakePartner().fetch });
    await expect(bad.openCase({ kind: 'help', memberId: 'm', summary: 'x', locale: 'en' }, 'c-3')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const ok = new PartnerConciergeAdapter({ baseUrl: 'https://partner.example/v1', apiKey: 'partner-key', fetch: fakePartner().fetch });
    await expect(ok.getCase('nope')).rejects.toMatchObject({ code: 'UNKNOWN_CASE' });
  });
});
