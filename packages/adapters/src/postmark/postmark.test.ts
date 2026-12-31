import { describe, expect, it } from 'vitest';
import { notifyContract } from '@zuz/ports/contracts';
import { PostmarkNotifyAdapter } from './postmark.ts';

function fakePostmark() {
  const sent: Record<string, unknown>[] = [];
  let n = 0;
  const fetchImpl: typeof globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers['x-postmark-server-token'] !== 'server-token') return Response.json({ ErrorCode: 10, Message: 'Bad token' }, { status: 401 });
    if (url.endsWith('/email/withTemplate')) {
      const m = JSON.parse(String(init?.body)) as { To: string; TemplateAlias: string };
      if (m.To === 'outage@example.com') return new Response('', { status: 503 });
      if (m.To === 'bounce@example.com') return Response.json({ ErrorCode: 406, Message: 'Inactive recipient' }, { status: 422 });
      if (m.TemplateAlias === 'broken') return Response.json({ ErrorCode: 1101, Message: 'Template missing' }, { status: 422 });
      sent.push(m);
      return Response.json({ MessageID: `pm_${++n}`, ErrorCode: 0, Message: 'OK' });
    }
    if (/\/messages\/outbound\/.+\/details$/.test(url)) {
      const id = decodeURIComponent(url.split('/').at(-2)!);
      return Response.json({ Status: 'Sent', MessageEvents: id === 'pm_2' ? [{ Type: 'Bounced' }] : [{ Type: 'Delivered' }] });
    }
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch: fetchImpl, sent };
}

const templates = { 'money.received': { en: 'money-received-en', he: 'money-received-he' }, broken: { en: 'broken', he: 'broken' } };
const make = () => new PostmarkNotifyAdapter({ serverToken: 'server-token', from: 'club@zuz.example', templates, fetch: fakePostmark().fetch });

notifyContract('postmark', make, { channel: 'email', goodRecipient: 'noa@example.com', badRecipient: 'not-an-email', bouncingRecipient: 'bounce@example.com', outageRecipient: 'outage@example.com' });

describe('PostmarkNotifyAdapter specifics', () => {
  it('uses the per-locale template alias, the broadcast stream for marketing, and reports later bounces', async () => {
    const pm = fakePostmark();
    const a = new PostmarkNotifyAdapter({ serverToken: 'server-token', from: 'club@zuz.example', templates, fetch: pm.fetch });
    const d1 = await a.send({ channel: 'email', to: 'noa@example.com', template: 'money.received', locale: 'he', data: { amount: '₪50' }, category: 'marketing' }, 'k1');
    expect(pm.sent[0]).toMatchObject({ TemplateAlias: 'money-received-he', MessageStream: 'broadcast', TemplateModel: { amount: '₪50' } });
    expect((await a.getDelivery(d1.messageId)).status).toBe('sent');
    const d2 = await a.send({ channel: 'email', to: 'dani@example.com', template: 'money.received', locale: 'en', data: {}, category: 'money' }, 'k2');
    expect(await a.getDelivery(d2.messageId)).toMatchObject({ status: 'failed', failureCode: 'INVALID_RECIPIENT' });
  });

  it('maps template errors to VALIDATION_FAILED and a bad token to PROVIDER_UNAVAILABLE', async () => {
    await expect(make().send({ channel: 'email', to: 'x@example.com', template: 'broken', locale: 'en', data: {}, category: 'money' }, 'k3')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    const bad = new PostmarkNotifyAdapter({ serverToken: 'wrong', from: 'x@zuz.example', templates, fetch: fakePostmark().fetch });
    await expect(bad.send({ channel: 'email', to: 'x@example.com', template: 'money.received', locale: 'en', data: {}, category: 'money' }, 'k4')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('says `notTaken` for a 429 and for nothing else (T-2097)', async () => {
    const failure = async (fetchImpl: () => Promise<Response>, timeoutMs = 1_000) => {
      const a = new PostmarkNotifyAdapter({ serverToken: 'server-token', from: 'club@zuz.example', templates, fetch: fetchImpl as typeof globalThis.fetch, timeoutMs });
      return a.send({ channel: 'email', to: 'noa@example.com', template: 'money.received', locale: 'en', data: {}, category: 'money' }, 'k5').catch((e: unknown) => e);
    };
    expect(await failure(async () => new Response('', { status: 429 }))).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: 'Postmark returned 429', notTaken: true });
    const others = [
      await failure(async () => new Response('', { status: 503 })),
      await failure(() => Promise.reject(new TypeError('fetch failed'))),
      await failure(() => new Promise<Response>(() => undefined), 5),
      await failure(async () => new Response('not json', { status: 200 })),
    ];
    for (const e of others) {
      expect(e).toBeInstanceOf(Error);
      expect((e as { notTaken?: true }).notTaken).toBeUndefined();
    }
  });

  const answered = async (fetchImpl: () => Promise<Response>, timeoutMs = 1_000) => {
    const a = new PostmarkNotifyAdapter({ serverToken: 'server-token', from: 'club@zuz.example', templates, fetch: fetchImpl as typeof globalThis.fetch, timeoutMs });
    return a.send({ channel: 'email', to: 'noa@example.com', template: 'money.received', locale: 'en', data: {}, category: 'money' }, 'k6').catch((e: unknown) => e);
  };
  const refusal = (ErrorCode: number) => async () => Response.json({ ErrorCode, Message: 'refused for noa@example.com' }, { status: 422 });

  it('TST-NOT-001 says `notTaken` for a 401 or a 403, whatever the body is (T-2387)', async () => {
    for (const status of [401, 403]) {
      for (const body of ['{"ErrorCode":10,"Message":"refused for noa@example.com"}', '', '<html><body>refused</body></html>']) {
        const e = await answered(async () => new Response(body, { status }));
        expect(e, `${status} ${body}`).toMatchObject({ name: 'NotifyError', code: 'PROVIDER_UNAVAILABLE', message: `Postmark returned ${status}`, notTaken: true });
      }
    }
  });

  it('TST-NOT-001 says `notTaken` for an error code that refuses the token, the sender or the permission to send (T-2387)', async () => {
    for (const code of [10, 412, 413, 1480]) {
      expect(await answered(refusal(code)), `code ${code}`).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: `Postmark error ${code}`, notTaken: true });
    }
  });

  it('keeps a refusal of the message itself apart and gives no mark when the mail may have gone (T-2387)', async () => {
    expect(await answered(refusal(406))).toMatchObject({ status: 'failed', failureCode: 'INVALID_RECIPIENT' });
    for (const code of [300, 1101]) {
      const e = await answered(refusal(code));
      expect(e, `code ${code}`).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect((e as { notTaken?: true }).notTaken).toBeUndefined();
    }
    const others = [
      await answered(async () => new Response('', { status: 500 })),
      await answered(async () => new Response('', { status: 503 })),
      await answered(() => Promise.reject(new TypeError('fetch failed'))),
      await answered(() => new Promise<Response>(() => undefined), 5),
      await answered(refusal(9999)),
      // Numbers that the provider's list of error codes does not hold.
      await answered(refusal(400)),
      await answered(refusal(405)),
      await answered(async () => new Response('<html></html>', { status: 422 })),
    ];
    for (const e of others) {
      expect(e).toBeInstanceOf(Error);
      expect((e as { notTaken?: true }).notTaken).toBeUndefined();
    }
  });
});
