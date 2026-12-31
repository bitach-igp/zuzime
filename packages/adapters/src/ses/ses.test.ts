import { describe, expect, it } from 'vitest';
import { notifyContract } from '@zuz/ports/contracts';
import type { Delivery, Notification, NotifyError } from '@zuz/ports';
import { SesNotifyAdapter, type SesTemplates } from './ses.ts';
import type { SesClientLike, SesSendInput } from './client.ts';
import { createSesClient, sesV2Client, wrapSesV2 } from './client.ts';

const named = (name: string, message = 'boom'): Error => Object.assign(new Error(message), { name });

/** A fake SES: counts accepted sends and throws the SDK's error names for chosen recipients. */
function fakeSes(failures: Record<string, Error> = {}) {
  const calls: SesSendInput[] = [];
  const client: SesClientLike = {
    async sendEmail(input) {
      const to = input.Destination.ToAddresses[0]!;
      if (to === 'outage@example.com') throw new TypeError(`fetch failed for ${to}`);
      const failure = failures[to];
      if (failure) throw failure;
      calls.push(input);
      return { messageId: `0100ses${calls.length}` };
    },
  };
  return { client, calls };
}

const templates: SesTemplates = {
  'money.received': {
    en: { subject: 'You received {{amount}}', html: '<p>{{from}} sent you {{amount}}</p>', text: '{{from}} sent you {{amount}}' },
    he: { subject: 'קיבלת {{amount}}', html: '<p>{{from}} שלח לך {{amount}}</p>' },
  },
  hostile: { en: { subject: 'Hi {{from}}', html: '<b>{{from}}</b>', text: '{{from}}' }, he: { subject: 'x', html: 'x' } },
};
const make = (opts: { configurationSet?: string; from?: string } = {}) => {
  const f = fakeSes();
  return { ...f, adapter: new SesNotifyAdapter({ client: f.client, from: 'Zuz <club@zuz.example>', templates, ...opts }) };
};
const n = (over: Partial<Notification> = {}): Notification => ({ channel: 'email', to: 'noa@example.com', template: 'money.received', locale: 'en', data: { amount: '₪50', from: 'Dani' }, category: 'money', ...over });
const simple = (i: SesSendInput) => i.Content.Simple;

notifyContract('ses', () => make().adapter, { channel: 'email', goodRecipient: 'noa@example.com', badRecipient: 'not-an-email', outageRecipient: 'outage@example.com' });

describe('SesNotifyAdapter', () => {
  it('sends once per key: a replay returns the first delivery and the fake counts one call', async () => {
    const { adapter, calls } = make();
    const a = await adapter.send(n(), 'key-12345678');
    const b = await adapter.send(n(), 'key-12345678');
    expect(b).toEqual(a);
    expect(a).toMatchObject({ messageId: '0100ses1', channel: 'email', status: 'sent' });
    expect(calls).toHaveLength(1);
    expect(await adapter.getDelivery(a.messageId)).toEqual(a);
  });

  it('collapses concurrent sends of one key into a single SES call', async () => {
    const { adapter, calls } = make();
    const [a, b] = await Promise.all([adapter.send(n(), 'key-concurrent'), adapter.send(n(), 'key-concurrent')]);
    expect(b).toEqual(a);
    expect(calls).toHaveLength(1);
  });

  it('a failed send is not remembered, so a retry with the same key sends', async () => {
    const calls: SesSendInput[] = [];
    let down = true;
    const client: SesClientLike = {
      async sendEmail(input) {
        if (down) throw named('SendingPausedException');
        calls.push(input);
        return { messageId: 'm-ok' };
      },
    };
    const adapter = new SesNotifyAdapter({ client, from: 'club@zuz.example', templates });
    await expect(adapter.send(n(), 'key-retry-123')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    down = false;
    await expect(adapter.send(n(), 'key-retry-123')).resolves.toMatchObject({ messageId: 'm-ok', status: 'sent' });
    expect(calls).toHaveLength(1);
  });

  it('wraps a Hebrew message as rtl and an English one as ltr, in UTF-8', async () => {
    const { adapter, calls } = make();
    await adapter.send(n({ locale: 'he' }), 'key-he-12345');
    await adapter.send(n({ locale: 'en' }), 'key-en-12345');
    const he = simple(calls[0]!)!;
    const en = simple(calls[1]!)!;
    expect(he.Body.Html!.Data).toContain('<html lang="he" dir="rtl">');
    expect(en.Body.Html!.Data).toContain('<html lang="en" dir="ltr">');
    expect(he.Subject).toEqual({ Data: 'קיבלת ₪50', Charset: 'UTF-8' });
    expect(he.Body.Html!.Charset).toBe('UTF-8');
    expect(he.Body.Text).toBeUndefined();
    expect(en.Body.Text).toEqual({ Data: 'Dani sent you ₪50', Charset: 'UTF-8' });
  });

  it('HTML-escapes untrusted data in the html part, leaves the text part plain, and strips CR and LF from the subject', async () => {
    const { adapter, calls } = make();
    const from = `<img src=x onerror="a()">&'\r\nBcc: evil@example.com`;
    await adapter.send(n({ template: 'hostile', data: { from } }), 'key-hostile-1');
    const s = simple(calls[0]!)!;
    expect(s.Body.Html!.Data).toContain('<b>&lt;img src=x onerror=&quot;a()&quot;&gt;&amp;&#39;');
    expect(s.Body.Html!.Data).not.toContain('<img');
    expect(s.Body.Text!.Data).toBe(from);
    expect(s.Subject.Data).not.toMatch(/[\r\n]/);
    expect(s.Subject.Data).toBe(`Hi <img src=x onerror="a()">&'Bcc: evil@example.com`);
  });

  it('treats a placeholder named like an object property as missing', async () => {
    const { adapter, calls } = make();
    await adapter.send(n({ template: 'hostile', data: {} }), 'key-proto-123');
    expect(simple(calls[0]!)!.Subject.Data).toBe('Hi ');
  });

  it('encodes a non-ASCII display name as RFC 2047 in FromEmailAddress and leaves ASCII forms byte for byte (T-1170)', async () => {
    const sentFrom = async (from: string) => {
      const { adapter, calls } = make({ from });
      await adapter.send(n(), `key-from-${calls.length}-xx`);
      return calls[0]!.FromEmailAddress;
    };
    const b64 = (t: string) => Buffer.from(t, 'utf8').toString('base64');
    expect(await sentFrom('club@zuz.example')).toBe('club@zuz.example');
    expect(await sentFrom('Zuz <club@zuz.example>')).toBe('Zuz <club@zuz.example>');
    expect(await sentFrom('קשר מועדון <club@zuz.example>')).toBe(`=?UTF-8?B?${b64('קשר מועדון')}?= <club@zuz.example>`);
    // a long name is split into encoded words of at most 75 characters, never inside a character
    const long = 'מועדון קשר '.repeat(8).trim();
    const out = await sentFrom(`${long} <club@zuz.example>`);
    const words = out!.slice(0, out!.lastIndexOf(' <')).split(' ');
    expect(words.length).toBeGreaterThan(1);
    for (const w of words) expect(w).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/]+=*\?=$/);
    expect(words.every((w) => w.length <= 75)).toBe(true);
    expect(words.map((w) => Buffer.from(w.slice(10, -2), 'base64').toString('utf8')).join('')).toBe(long);
    expect(out!.endsWith(' <club@zuz.example>')).toBe(true);
  });

  it('passes the configuration set only when set, and sends the category as an email tag', async () => {
    const without = make();
    await without.adapter.send(n({ category: 'security' }), 'key-noconf-12');
    expect('ConfigurationSetName' in without.calls[0]!).toBe(false);
    expect(without.calls[0]).toMatchObject({ FromEmailAddress: 'Zuz <club@zuz.example>', Destination: { ToAddresses: ['noa@example.com'] }, EmailTags: [{ Name: 'category', Value: 'security' }] });
    const withSet = make({ configurationSet: 'zuz-events' });
    await withSet.adapter.send(n(), 'key-conf-12345');
    expect(withSet.calls[0]!.ConfigurationSetName).toBe('zuz-events');
  });

  it('rejects an unknown template, an unknown locale and a non-email channel with typed errors', async () => {
    const { adapter, calls } = make();
    await expect(adapter.send(n({ template: 'nope' }), 'key-tpl-12345')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(adapter.send(n({ locale: 'fr' as 'en' }), 'key-loc-12345')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    for (const locale of ['constructor', '__proto__', 'toString']) {
      await expect(adapter.send(n({ locale: locale as 'en' }), `key-loc-${locale}`)).rejects.toMatchObject({ name: 'NotifyError', code: 'VALIDATION_FAILED' });
    }
    await expect(adapter.send(n({ template: 'constructor' }), 'key-tpl-ctor-1')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(adapter.send(n({ channel: 'sms', to: '+972501234567' }), 'key-chan-1234')).rejects.toMatchObject({ code: 'UNSUPPORTED_CHANNEL' });
    await expect(adapter.send(n({ to: 'a@b.example\r\nBcc: x@y.example' }), 'key-crlf-1234')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['AccountSuspendedException', 'PROVIDER_UNAVAILABLE'],
    ['SendingPausedException', 'PROVIDER_UNAVAILABLE'],
    ['MailFromDomainNotVerifiedException', 'PROVIDER_UNAVAILABLE'],
    ['TooManyRequestsException', 'PROVIDER_UNAVAILABLE'],
    ['LimitExceededException', 'PROVIDER_UNAVAILABLE'],
    ['NotFoundException', 'PROVIDER_UNAVAILABLE'],
    ['InternalServiceErrorException', 'PROVIDER_UNAVAILABLE'],
    ['CredentialsProviderError', 'PROVIDER_UNAVAILABLE'],
    ['BadRequestException', 'VALIDATION_FAILED'],
    ['MessageRejected', 'VALIDATION_FAILED'],
  ])('maps the SES error %s to %s and never echoes the recipient', async (name, code) => {
    const f = fakeSes({ 'noa@example.com': named(name, 'Email address is not verified: noa@example.com') });
    const adapter = new SesNotifyAdapter({ client: f.client, from: 'club@zuz.example', templates });
    const err = await adapter.send(n(), 'key-err-123456').catch((e: unknown) => e as Error);
    expect(err).toMatchObject({ name: 'NotifyError', code });
    expect((err as Error).message).not.toContain('noa@example.com');
  });

  it('says `notTaken` for the refusals SES names without sending, and for nothing else (T-2097)', async () => {
    const saysSo = async (e: Error) => {
      const adapter = new SesNotifyAdapter({ client: { sendEmail: () => Promise.reject(e) }, from: 'club@zuz.example', templates });
      return ((await adapter.send(n(), 'key-taken-123').catch((x: unknown) => x)) as NotifyError).notTaken;
    };
    for (const name of ['TooManyRequestsException', 'LimitExceededException', 'SendingPausedException', 'AccountSuspendedException', 'MailFromDomainNotVerifiedException']) expect(await saysSo(named(name)), name).toBe(true);
    // A lost connection, a timeout, a server error and an answer with no id: the mail may have gone.
    for (const e of [new TypeError('fetch failed'), named('timeout'), named('AbortError'), named('InternalServiceErrorException'), named('NotFoundException'), new Error('no MessageId')]) expect(await saysSo(e), e.name).toBeUndefined();
  });

  it('TST-NOT-001 says `notTaken` for a refusal of the signature, the key, the token or the permission (T-2387)', async () => {
    const failure = async (name: string) => {
      const adapter = new SesNotifyAdapter({ client: { sendEmail: () => Promise.reject(named(name, 'refused for noa@example.com')) }, from: 'club@zuz.example', templates });
      return adapter.send(n(), 'key-auth-1234').catch((x: unknown) => x);
    };
    for (const name of ['AccessDeniedException', 'UnrecognizedClientException', 'InvalidClientTokenId', 'InvalidSignatureException', 'SignatureDoesNotMatch', 'IncompleteSignature', 'MissingAuthenticationTokenException', 'ExpiredTokenException', 'ExpiredToken', 'CredentialsProviderError']) {
      expect(await failure(name), name).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: `SES send failed (${name})`, notTaken: true });
    }
    // A server error, a timeout and a name that is not on the list: the mail may have gone.
    for (const name of ['InternalFailure', 'ServiceUnavailable', 'InternalServiceErrorException', 'TimeoutError', 'UnknownError', 'SomeNewException']) {
      const err = (await failure(name)) as NotifyError;
      expect(err.code, name).toBe('PROVIDER_UNAVAILABLE');
      expect(err.notTaken, name).toBeUndefined();
    }
  });

  it('answers getDelivery for an unknown id with UNKNOWN_MESSAGE', async () => {
    await expect(make().adapter.getDelivery('nope')).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
  });
});

describe('SES client wrapper', () => {
  it('createSesClient builds from a region alone, without a network call or credentials', () => {
    expect(typeof createSesClient({ region: 'us-east-1' }).sendEmail).toBe('function');
  });

  it('the SDK client makes one attempt per send, so a lost response is never retried into a second email', async () => {
    await expect(sesV2Client({ region: 'us-east-1' }).config.maxAttempts()).resolves.toBe(1);
  });

  it('wrapSesV2 sends a SendEmail command and returns the message id, or fails when SES returns none', async () => {
    const seen: { name: string; input: unknown }[] = [];
    const sdk = (res: { MessageId?: string }) => ({ send: async (c: { constructor: { name: string }; input: unknown }) => (seen.push({ name: c.constructor.name, input: c.input }), res) });
    const input: SesSendInput = { FromEmailAddress: 'a@b.example', Destination: { ToAddresses: ['c@d.example'] }, Content: { Simple: { Subject: { Data: 's' }, Body: { Html: { Data: 'h' } } } }, EmailTags: [] };
    await expect(wrapSesV2(sdk({ MessageId: 'm1' })).sendEmail(input)).resolves.toEqual({ messageId: 'm1' });
    expect(seen).toEqual([{ name: 'SendEmailCommand', input }]);
    await expect(wrapSesV2(sdk({})).sendEmail(input)).rejects.toThrow('no MessageId');
  });
});

// T-1427: getDelivery reads the delivery status store first (T-1154 D9, D2, D3), then what send returned in this process.
describe('SesNotifyAdapter getDelivery with a delivery status store (T-1427)', () => {
  const failedRow = (messageId: string): Delivery => ({ messageId, channel: 'email', status: 'failed', failureCode: 'INVALID_RECIPIENT' });
  const fakeStore = (rows: Record<string, Delivery> = {}) => {
    const asked: string[] = [];
    return { asked, latest: async (id: string) => (asked.push(id), rows[id]) };
  };
  const withStore = (deliveryStatus: { latest(id: string): Promise<Delivery | undefined> }) => {
    const f = fakeSes();
    return { ...f, adapter: new SesNotifyAdapter({ client: f.client, from: 'Zuz <club@zuz.example>', templates, deliveryStatus }) };
  };

  it('A1 the store says failed after send: failed with that code; a fresh adapter over the same store answers the same; no row answers what send returned; an unknown id is UNKNOWN_MESSAGE', async () => {
    const store = fakeStore();
    const { adapter } = withStore(store);
    const sent = await adapter.send(n(), 'key-ses-1427');
    expect(await adapter.getDelivery(sent.messageId)).toEqual(sent); // no store row: what send returned
    const rows = { [sent.messageId]: failedRow(sent.messageId) };
    const withRow = withStore(fakeStore(rows)).adapter;
    expect(await withRow.getDelivery(sent.messageId)).toEqual({ messageId: sent.messageId, channel: 'email', status: 'failed', failureCode: 'INVALID_RECIPIENT' });
    const live = new SesNotifyAdapter({ client: fakeSes().client, from: 'Zuz <club@zuz.example>', templates, deliveryStatus: fakeStore(rows) });
    expect(await live.getDelivery(sent.messageId)).toMatchObject({ status: 'failed', failureCode: 'INVALID_RECIPIENT' }); // fresh adapter, empty `known`
    await expect(withStore(fakeStore()).adapter.getDelivery('neither')).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
  });

  it('A1 the store answer wins over the in-memory entry for the same send', async () => {
    const f = fakeSes();
    const rows: { current?: Delivery } = {};
    const adapter = new SesNotifyAdapter({ client: f.client, from: 'Zuz <club@zuz.example>', templates, deliveryStatus: { latest: async () => rows.current } });
    const sent = await adapter.send(n(), 'key-ses-1427b');
    rows.current = failedRow(sent.messageId);
    expect((await adapter.getDelivery(sent.messageId)).status).toBe('failed');
  });

  it('A3 a store that throws is PROVIDER_UNAVAILABLE and the message names no recipient and no id; a row for another channel is ignored', async () => {
    const f = fakeSes();
    const boom = new SesNotifyAdapter({ client: f.client, from: 'Zuz <club@zuz.example>', templates, deliveryStatus: { latest: async () => { throw new Error('db down for noa@example.com'); } } });
    const sent = await boom.send(n(), 'key-ses-1427c');
    const err = await boom.getDelivery(sent.messageId).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((err as Error).message).not.toContain('noa@example.com');
    expect((err as Error).message).not.toContain(sent.messageId);
    const other = new SesNotifyAdapter({ client: f.client, from: 'Zuz <club@zuz.example>', templates, deliveryStatus: { latest: async (id) => ({ messageId: id, channel: 'sms', status: 'failed', failureCode: 'INVALID_RECIPIENT' }) } });
    const s2 = await other.send(n(), 'key-ses-1427d');
    expect(await other.getDelivery(s2.messageId)).toEqual(s2); // the sms row is ignored: send's entry stands
    await expect(other.getDelivery('unknown-id')).rejects.toMatchObject({ code: 'UNKNOWN_MESSAGE' });
  });

  it('send never writes the store', async () => {
    const calls: string[] = [];
    const store = { latest: async (id: string) => (calls.push(id), undefined), record: () => { throw new Error('send must not write'); } };
    const { adapter } = withStore(store);
    await adapter.send(n(), 'key-ses-1427e');
    expect(calls).toEqual([]);
  });
});

// A4: the contract still holds with a store (an empty fake).
notifyContract('ses+store', () => new SesNotifyAdapter({ client: fakeSes().client, from: 'Zuz <club@zuz.example>', templates, deliveryStatus: { latest: async () => undefined } }), { channel: 'email', goodRecipient: 'noa@example.com', badRecipient: 'not-an-email', outageRecipient: 'outage@example.com' });
