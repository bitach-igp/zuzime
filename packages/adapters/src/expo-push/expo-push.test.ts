import { describe, expect, it } from 'vitest';
import { notifyContract } from '@zuz/ports/contracts';
import { ExpoPushNotifyAdapter, render } from './expo-push.ts';

/** In-memory Expo Push API: tickets by token, receipts on request. */
function fakeExpo() {
  const sent: { to: string; title: string; body: string; priority: string }[] = [];
  let n = 0;
  const receipts = new Map<string, { status: 'ok' | 'error'; details?: { error: string } }>();
  const fetchImpl: typeof globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? 'null')) as never;
    if (url.endsWith('/send')) {
      const [m] = body as { to: string; title: string; body: string; priority: string }[];
      if (m!.to === 'ExponentPushToken[outage]') return new Response('bad gateway', { status: 502 });
      sent.push(m!);
      const id = `ticket_${++n}`;
      if (m!.to === 'ExponentPushToken[gone]') return Response.json({ data: [{ status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered' } }] });
      receipts.set(id, m!.to === 'ExponentPushToken[later-gone]' ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' });
      return Response.json({ data: [{ status: 'ok', id }] });
    }
    if (url.endsWith('/getReceipts')) {
      const { ids } = body as { ids: string[] };
      return Response.json({ data: Object.fromEntries(ids.filter((i) => receipts.has(i)).map((i) => [i, receipts.get(i)])) });
    }
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch: fetchImpl, sent };
}

const templates = { 'money.received': { title: { en: 'Money received', he: 'כסף התקבל' }, body: { en: '{{from}} sent you {{amount}}', he: '{{from}} שלח לך {{amount}}' } } };
const make = () => new ExpoPushNotifyAdapter({ templates, fetch: fakeExpo().fetch });

notifyContract('expo-push', make, { channel: 'push', goodRecipient: 'ExponentPushToken[abc]', badRecipient: 'not-a-token', bouncingRecipient: 'ExponentPushToken[gone]', outageRecipient: 'ExponentPushToken[outage]' });

describe('ExpoPushNotifyAdapter specifics', () => {
  it('renders the localised template, sets high priority for security, and reports receipts', async () => {
    const expo = fakeExpo();
    const a = new ExpoPushNotifyAdapter({ templates, fetch: expo.fetch });
    const d = await a.send({ channel: 'push', to: 'ExponentPushToken[abc]', template: 'money.received', locale: 'he', data: { from: 'דני', amount: '₪50' }, category: 'security' }, 'k1');
    expect(d.status).toBe('queued');
    expect(expo.sent[0]).toMatchObject({ title: 'כסף התקבל', body: 'דני שלח לך ₪50', priority: 'high' });
    expect((await a.getDelivery(d.messageId)).status).toBe('sent');
    const later = await a.send({ channel: 'push', to: 'ExponentPushToken[later-gone]', template: 'money.received', locale: 'en', data: {}, category: 'money' }, 'k2');
    expect((await a.getDelivery(later.messageId))).toMatchObject({ status: 'failed', failureCode: 'INVALID_RECIPIENT' });
    expect(render('{{a}}-{{b}}', 'en', { a: 'x' })).toBe('x-');
  });

  it('refuses other channels and unknown templates', async () => {
    await expect(make().send({ channel: 'sms', to: '+972501234567', template: 'money.received', locale: 'en', data: {}, category: 'money' }, 'k3')).rejects.toMatchObject({ code: 'UNSUPPORTED_CHANNEL' });
    await expect(make().send({ channel: 'push', to: 'ExponentPushToken[abc]', template: 'nope', locale: 'en', data: {}, category: 'money' }, 'k4')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});

// T-1663: `getDelivery` for a message id this adapter instance does not hold (a restart, or another worker).
type Receipt = { status: 'ok' | 'error'; details?: { error: string } };
const ticketId = (n: number) => `0190a1b2-c3d4-4e5f-8a6b-${String(n).padStart(12, '0')}`;

/** A fake Expo whose ticket ids are UUID-shaped, as Expo's are; counts the calls made to each endpoint. */
function fakeExpoUuid() {
  let n = 0;
  const receipts = new Map<string, Receipt>();
  const calls = { send: 0, getReceipts: 0 };
  const mode: { receipts: 'normal' | 'status' | 'throw' | 'garbled'; status: number } = { receipts: 'normal', status: 500 };
  const fetchImpl: typeof globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? 'null')) as never;
    if (url.endsWith('/send')) {
      calls.send++;
      const [m] = body as { to: string }[];
      const id = ticketId(++n);
      receipts.set(id, m!.to === 'ExponentPushToken[later-gone]' ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok' });
      return Response.json({ data: [{ status: 'ok', id }] });
    }
    if (url.endsWith('/getReceipts')) {
      calls.getReceipts++;
      if (mode.receipts === 'throw') throw new TypeError('network down');
      if (mode.receipts === 'status') return new Response('upstream', { status: mode.status });
      if (mode.receipts === 'garbled') return new Response('<html>not json</html>', { status: 200 });
      const { ids } = body as { ids: string[] };
      return Response.json({ data: Object.fromEntries(ids.filter((i) => receipts.has(i)).map((i) => [i, receipts.get(i)])) });
    }
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch: fetchImpl, receipts, calls, mode };
}

const note = (to: string) => ({ channel: 'push' as const, to, template: 'money.received', locale: 'en' as const, data: { from: 'Dani', amount: '$5' }, category: 'money' as const });
const ID = ticketId(900);

describe('ExpoPushNotifyAdapter getDelivery for an id it does not hold (T-1663)', () => {
  const adapterOver = (expo: ReturnType<typeof fakeExpoUuid>) => new ExpoPushNotifyAdapter({ templates, fetch: expo.fetch });

  it('N1 a UUID-shaped unknown id whose receipt is ok answers sent, and the answer is cached', async () => {
    const expo = fakeExpoUuid();
    expo.receipts.set(ID, { status: 'ok' });
    const a = adapterOver(expo);
    expect(await a.getDelivery(ID)).toEqual({ messageId: ID, channel: 'push', status: 'sent' });
    expect(await a.getDelivery(ID)).toEqual({ messageId: ID, channel: 'push', status: 'sent' });
    expect(expo.calls.getReceipts).toBe(1);
  });

  it('N2 a DeviceNotRegistered receipt answers failed INVALID_RECIPIENT, cached', async () => {
    const expo = fakeExpoUuid();
    expo.receipts.set(ID, { status: 'error', details: { error: 'DeviceNotRegistered' } });
    const a = adapterOver(expo);
    const want = { messageId: ID, channel: 'push', status: 'failed', failureCode: 'INVALID_RECIPIENT' };
    expect(await a.getDelivery(ID)).toEqual(want);
    expect(await a.getDelivery(ID)).toEqual(want);
    expect(expo.calls.getReceipts).toBe(1);
  });

  it('N3 any other error receipt answers failed PROVIDER_UNAVAILABLE, cached', async () => {
    const expo = fakeExpoUuid();
    expo.receipts.set(ID, { status: 'error', details: { error: 'MessageTooBig' } });
    const a = adapterOver(expo);
    const want = { messageId: ID, channel: 'push', status: 'failed', failureCode: 'PROVIDER_UNAVAILABLE' };
    expect(await a.getDelivery(ID)).toEqual(want);
    expect(await a.getDelivery(ID)).toEqual(want);
    expect(expo.calls.getReceipts).toBe(1);
  });

  it('N4 a receipt Expo does not have is UNKNOWN_MESSAGE, never queued and never cached: a later call asks again', async () => {
    const expo = fakeExpoUuid();
    const a = adapterOver(expo);
    await expect(a.getDelivery(ID)).rejects.toMatchObject({ name: 'NotifyError', code: 'UNKNOWN_MESSAGE' });
    await expect(a.getDelivery(ID)).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
    expect(expo.calls.getReceipts).toBe(2);
    expo.receipts.set(ID, { status: 'ok' });
    expect((await a.getDelivery(ID)).status).toBe('sent');
    expect(expo.calls.getReceipts).toBe(3);
  });

  it('N5 a non-2xx answer, an unreadable body or a transport failure is PROVIDER_UNAVAILABLE and caches nothing', async () => {
    const expo = fakeExpoUuid();
    expo.receipts.set(ID, { status: 'ok' });
    const a = adapterOver(expo);
    for (const status of [429, 500, 503, 404]) {
      expo.mode.receipts = 'status';
      expo.mode.status = status;
      await expect(a.getDelivery(ID)).rejects.toMatchObject({ name: 'NotifyError', code: 'PROVIDER_UNAVAILABLE' });
    }
    expo.mode.receipts = 'throw';
    await expect(a.getDelivery(ID)).rejects.toMatchObject({ name: 'NotifyError', code: 'PROVIDER_UNAVAILABLE' });
    expo.mode.receipts = 'garbled';
    await expect(a.getDelivery(ID)).rejects.toMatchObject({ name: 'NotifyError', code: 'PROVIDER_UNAVAILABLE' });
    expo.mode.receipts = 'normal';
    expect((await a.getDelivery(ID)).status).toBe('sent');
    expect(expo.calls.getReceipts).toBe(7);
  });

  it('N6 an id that is not UUID-shaped is UNKNOWN_MESSAGE and makes no call at all', async () => {
    const expo = fakeExpoUuid();
    const a = adapterOver(expo);
    for (const id of ['nope', 'ses-a5-1', 'SM1', 'ticket_1', '', ID.slice(1), `${ID}0`, `${ID}\n`, ID.replace(/-/g, ''), ` ${ID}`]) {
      await expect(a.getDelivery(id)).rejects.toMatchObject({ name: 'NotifyError', code: 'UNKNOWN_MESSAGE' });
    }
    expect(expo.calls).toEqual({ send: 0, getReceipts: 0 });
    expo.receipts.set(ID.toUpperCase(), { status: 'ok' });
    expect((await a.getDelivery(ID.toUpperCase())).status).toBe('sent'); // the shape is case-insensitive
  });

  it('N7 a second adapter with an empty map reads the receipt of an id the first one sent (a restart)', async () => {
    const expo = fakeExpoUuid();
    const first = adapterOver(expo);
    const ok = await first.send(note('ExponentPushToken[abc]'), 'n7-ok');
    const gone = await first.send(note('ExponentPushToken[later-gone]'), 'n7-gone');
    expect(ok.status).toBe('queued');
    const second = adapterOver(expo);
    expect(await second.getDelivery(ok.messageId)).toEqual({ messageId: ok.messageId, channel: 'push', status: 'sent' });
    expect(await second.getDelivery(gone.messageId)).toMatchObject({ status: 'failed', failureCode: 'INVALID_RECIPIENT' });
    expect(expo.calls.send).toBe(2);
  });

  it('N8 a known id behaves as before: a queued ticket stays queued when the receipt is absent or the call fails, and a known final answer makes no call', async () => {
    const expo = fakeExpoUuid();
    const a = adapterOver(expo);
    const d = await a.send(note('ExponentPushToken[abc]'), 'n8');
    expo.receipts.delete(d.messageId);
    expect(await a.getDelivery(d.messageId)).toEqual(d);
    expo.mode.receipts = 'throw';
    expect(await a.getDelivery(d.messageId)).toEqual(d);
    expo.mode.receipts = 'status';
    expect(await a.getDelivery(d.messageId)).toEqual(d);
    expo.mode.receipts = 'normal';
    expo.receipts.set(d.messageId, { status: 'ok' });
    expect((await a.getDelivery(d.messageId)).status).toBe('sent');
    const calls = expo.calls.getReceipts;
    expect((await a.getDelivery(d.messageId)).status).toBe('sent');
    expect(expo.calls.getReceipts).toBe(calls);
  });
});

// T-1670: the receipt request carries the same access token header as the send.
const FAKE_TOKEN = 'test-expo-token-not-real';
const AUTH = `Bearer ${FAKE_TOKEN}`;

/** A recording fake Expo (UUID-shaped ids): each request's endpoint, headers and url; `answer` shapes the receipt answers. */
function recordingExpo() {
  const inner = fakeExpoUuid();
  const requests: { endpoint: 'send' | 'getReceipts'; url: string; headers: Headers }[] = [];
  const answer: { mode: 'normal' | 'status' | 'throw' | 'garbled' | 'empty'; status: number } = { mode: 'normal', status: 500 };
  const fetchImpl: typeof globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    requests.push({ endpoint: url.endsWith('/send') ? 'send' : 'getReceipts', url, headers: new Headers(init?.headers) });
    if (url.endsWith('/send') && String(init?.body).includes('ExponentPushToken[outage]')) return new Response('bad gateway', { status: 502 });
    if (url.endsWith('/getReceipts')) {
      if (answer.mode === 'throw') throw new TypeError('network down');
      if (answer.mode === 'status') return new Response('upstream', { status: answer.status });
      if (answer.mode === 'garbled') return new Response('<html>not json</html>', { status: 200 });
      if (answer.mode === 'empty') return Response.json({ data: {} });
    }
    return inner.fetch(input, init);
  }) as typeof globalThis.fetch;
  return { fetch: fetchImpl, requests, receipts: inner.receipts, answer };
}

describe('ExpoPushNotifyAdapter sends the access token on every request (T-1670)', () => {
  const over = (expo: ReturnType<typeof recordingExpo>, accessToken?: string) => new ExpoPushNotifyAdapter({ templates, fetch: expo.fetch, ...(accessToken ? { accessToken } : {}) });

  it('R1 with a token, the send request carries the bearer header and its content type', async () => {
    const expo = recordingExpo();
    await over(expo, FAKE_TOKEN).send(note('ExponentPushToken[abc]'), 'r1');
    expect(expo.requests).toHaveLength(1);
    expect(expo.requests[0]!.headers.get('authorization')).toBe(AUTH);
    expect(expo.requests[0]!.headers.get('content-type')).toBe('application/json');
  });

  it('R2 with a token, a held queued id makes one getReceipts request with the same header, and the answer is read as before', async () => {
    const expo = recordingExpo();
    const a = over(expo, FAKE_TOKEN);
    const d = await a.send(note('ExponentPushToken[abc]'), 'r2');
    expect((await a.getDelivery(d.messageId)).status).toBe('sent');
    const receipt = expo.requests.filter((r) => r.endpoint === 'getReceipts');
    expect(receipt).toHaveLength(1);
    expect(receipt[0]!.headers.get('authorization')).toBe(expo.requests[0]!.headers.get('authorization'));
    expect(receipt[0]!.headers.get('authorization')).toBe(AUTH);
    expect(receipt[0]!.headers.get('content-type')).toBe('application/json');
  });

  it('R3 with a token, a UUID-shaped id the adapter does not hold makes one getReceipts request with the same header', async () => {
    const expo = recordingExpo();
    expo.receipts.set(ID, { status: 'error', details: { error: 'DeviceNotRegistered' } });
    expect(await over(expo, FAKE_TOKEN).getDelivery(ID)).toMatchObject({ status: 'failed', failureCode: 'INVALID_RECIPIENT' });
    expect(expo.requests).toHaveLength(1);
    expect(expo.requests[0]!.endpoint).toBe('getReceipts');
    expect(expo.requests[0]!.headers.get('authorization')).toBe(AUTH);
  });

  it('R4 with no token, no request carries an authorization header at all', async () => {
    const expo = recordingExpo();
    const a = over(expo);
    const d = await a.send(note('ExponentPushToken[abc]'), 'r4');
    await a.getDelivery(d.messageId);
    expo.receipts.set(ID, { status: 'ok' });
    await over(expo).getDelivery(ID);
    expect(expo.requests.map((r) => r.endpoint)).toEqual(['send', 'getReceipts', 'getReceipts']);
    for (const r of expo.requests) expect(r.headers.has('authorization')).toBe(false);
  });

  it('R5 with a token, no thrown NotifyError (message, JSON or String) contains it, and it is in no url', async () => {
    const expo = recordingExpo();
    const a = over(expo, FAKE_TOKEN);
    const errors: unknown[] = [];
    const grab = async (p: Promise<unknown>) => {
      try {
        await p;
        throw new Error('expected a rejection');
      } catch (e) {
        errors.push(e);
      }
    };
    await grab(a.send(note('ExponentPushToken[outage]'), 'r5-502')); // the fake answers 502 for this token
    const throwing = new ExpoPushNotifyAdapter({ templates, accessToken: FAKE_TOKEN, fetch: (async () => { throw new TypeError(`network down ${FAKE_TOKEN}`); }) as typeof fetch });
    await grab(throwing.send(note('ExponentPushToken[abc]'), 'r5-throw'));
    await grab(throwing.getDelivery(ID));
    for (const status of [401, 503]) {
      expo.answer.mode = 'status';
      expo.answer.status = status;
      await grab(a.getDelivery(ID));
    }
    expo.answer.mode = 'garbled';
    await grab(a.getDelivery(ID));
    expo.answer.mode = 'empty';
    await grab(a.getDelivery(ID)); // UNKNOWN_MESSAGE
    expect(errors).toHaveLength(7);
    for (const e of errors) {
      expect((e as Error).name).toBe('NotifyError');
      expect((e as Error).message).not.toContain(FAKE_TOKEN);
      expect(JSON.stringify(e)).not.toContain(FAKE_TOKEN);
      expect(String(e)).not.toContain(FAKE_TOKEN);
    }
    for (const r of expo.requests) expect(r.url).not.toContain(FAKE_TOKEN);
  });
});
