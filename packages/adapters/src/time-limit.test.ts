// T-1995 (REQ-NOT-001): every request to a text, push or mail provider ends at its time limit. Each client runs its real transport
// against a local server that says nothing, or sends its headers and stops.
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { PinpointSMSVoiceV2Client } from '@aws-sdk/client-pinpoint-sms-voice-v2';
import { SESv2Client } from '@aws-sdk/client-sesv2';
import { NotifyError, type Channel, type Delivery, type Notification, type NotifyPort } from '@zuz/ports';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEumSmsClient, wrapEumSms } from './eum-sms/client.ts';
import { EumSmsNotifyAdapter } from './eum-sms/eum-sms.ts';
import { ExpoPushNotifyAdapter } from './expo-push/expo-push.ts';
import { PostmarkNotifyAdapter } from './postmark/postmark.ts';
import { createSesClient, wrapSesV2 } from './ses/client.ts';
import { SesNotifyAdapter } from './ses/ses.ts';
import { SEND_TIMEOUT_MS } from './time-limit.ts';
import { TwilioNotifyAdapter } from './twilio/twilio.ts';

/** Room for an AWS client's first request on a busy machine. */
const LIMIT = 1_000;
vi.setConfig({ testTimeout: 20_000 });
const PHONE = '+972501234567';
const MAIL = 'noa@example.com';
const DEVICE = 'ExponentPushToken[abc]';
const TOKEN = 'fake-token-for-tests';
const TEXT = 'words-of-the-message';
const TICKET = '0190a1b2-c3d4-4e5f-8a6b-000000000001';

type Mode = 'answer' | 'silent' | 'stalled' | 'dropped';
let server: Server;
let base = '';
let mode: Mode = 'answer';
let answer: unknown = {};
/** One entry for each request: `cut` resolves when its connection ends before an answer did. */
let requests: { url: string; cut: Promise<void> }[] = [];

beforeAll(async () => {
  const reply = (res: ServerResponse): void => {
    if (mode === 'silent') return;
    if (mode === 'dropped') return void res.destroy();
    res.writeHead(200, { 'content-type': 'application/json' });
    if (mode === 'stalled') return void res.write('{');
    res.end(JSON.stringify(answer));
  };
  server = createServer((req, res) => {
    requests.push({ url: req.url ?? '', cut: new Promise((done) => res.on('close', () => !res.writableFinished && done())) });
    req.resume().on('end', () => reply(res));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The AWS clients read these when they send; they stay until the last test ends, so no request leaves this machine. What would go before
  // the endpoint (one of a single service, a switch that ignores it, a shared file) is set or taken away too.
  const local = { AWS_ENDPOINT_URL: base, AWS_ENDPOINT_URL_SESV2: base, AWS_ENDPOINT_URL_PINPOINT_SMS_VOICE_V2: base, AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test' };
  for (const [k, v] of Object.entries(local)) vi.stubEnv(k, v);
  for (const k of ['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS', 'AWS_PROFILE', 'AWS_SESSION_TOKEN']) vi.stubEnv(k, undefined);
});
afterAll(() => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  [mode, answer, requests] = ['answer', {}, []];
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const both = <T>(v: T): { t: Record<'en' | 'he', T> } => ({ t: { en: v, he: v } });
const notice = (channel: Channel, to: string): Notification => ({ channel, to, template: 't', locale: 'en', data: { code: TEXT }, category: 'security' });

interface Client {
  name: string;
  /** `timeoutMs` left out is the client as the registry builds it. */
  make(timeoutMs?: number): NotifyPort;
  notice: Notification;
  /** The provider's good answer, and what the client makes of it. */
  good: unknown;
  sent: Delivery;
}
const limit = (timeoutMs?: number) => (timeoutMs === undefined ? {} : { timeoutMs });
const clients: Client[] = [
  { name: 'eum-sms', make: (ms) => new EumSmsNotifyAdapter({ client: createEumSmsClient({ region: 'us-east-1', ...limit(ms) }), originationIdentity: 'pool-0123', templates: both('{{code}}') }), notice: notice('sms', PHONE), good: { MessageId: 'm1' }, sent: { messageId: 'm1', channel: 'sms', status: 'sent' } },
  { name: 'ses', make: (ms) => new SesNotifyAdapter({ client: createSesClient({ region: 'us-east-1', ...limit(ms) }), from: 'club@zuz.example', templates: both({ subject: 's', html: '{{code}}' }) }), notice: notice('email', MAIL), good: { MessageId: 'm1' }, sent: { messageId: 'm1', channel: 'email', status: 'sent' } },
  { name: 'expo-push', make: (ms) => new ExpoPushNotifyAdapter({ accessToken: TOKEN, baseUrl: base, templates: { t: { title: { en: 't', he: 't' }, body: { en: '{{code}}', he: '{{code}}' } } }, ...limit(ms) }), notice: notice('push', DEVICE), good: { data: [{ status: 'ok', id: TICKET }] }, sent: { messageId: TICKET, channel: 'push', status: 'queued' } },
  { name: 'twilio', make: (ms) => new TwilioNotifyAdapter({ accountSid: 'ACxxx', authToken: TOKEN, from: { sms: '+12025550100' }, baseUrl: base, templates: both('{{code}}'), ...limit(ms) }), notice: notice('sms', PHONE), good: { sid: 'SM1', status: 'queued' }, sent: { messageId: 'SM1', channel: 'sms', status: 'queued' } },
  { name: 'postmark', make: (ms) => new PostmarkNotifyAdapter({ serverToken: TOKEN, from: 'club@zuz.example', baseUrl: base, templates: both('alias'), ...limit(ms) }), notice: notice('email', MAIL), good: { MessageID: 'pm1', ErrorCode: 0 }, sent: { messageId: 'pm1', channel: 'email', status: 'sent' } },
];

const failure = (p: Promise<unknown>): Promise<NotifyError> => p.then(() => expect.unreachable('expected a rejection'), (e: unknown) => e as NotifyError);
/** The call ended at the limit, not before it and not long after. */
async function atLimit<T>(call: () => Promise<T>): Promise<T> {
  const from = performance.now();
  const out = await call();
  const took = performance.now() - from;
  expect(took).toBeGreaterThanOrEqual(LIMIT - 5);
  expect(took).toBeLessThan(LIMIT + 1_500);
  return out;
}
const oneRequestCut = async (): Promise<void> => {
  expect(requests).toHaveLength(1);
  await requests[0]!.cut;
  await wait(50);
  expect(requests).toHaveLength(1);
};

describe.each(clients)('$name: a send has a time limit (T-1995)', (c) => {
  it.each(['silent', 'stalled'] as const)('a %s provider: the send ends at the limit as a lost connection does, its one request is aborted', async (how) => {
    mode = 'dropped';
    const lost = await failure(c.make(LIMIT).send(c.notice, 'key-lost-1'));
    [mode, requests] = [how, []];
    const e = await atLimit(() => failure(c.make(LIMIT).send(c.notice, 'key-limit-1')));
    expect(e).toBeInstanceOf(NotifyError);
    expect([e.constructor, e.name, e.code]).toEqual([lost.constructor, lost.name, lost.code]);
    expect(e.code).toBe('PROVIDER_UNAVAILABLE');
    expect(e.message).toMatch(/\btimeout\b/);
    for (const secret of [PHONE, MAIL, DEVICE, TOKEN, TEXT, base]) expect(`${String(e)} ${JSON.stringify(e)} ${e.stack} ${String(e.cause)}`).not.toContain(secret);
    await oneRequestCut();
  });

  it('an answer inside the limit is as before, and a key whose send ended at the limit can be sent again', async () => {
    const adapter = c.make(LIMIT);
    mode = 'silent';
    await failure(adapter.send(c.notice, 'key-again-1'));
    [mode, answer] = ['answer', c.good];
    expect(await adapter.send(c.notice, 'key-again-1')).toEqual(c.sent);
    expect(await adapter.send(c.notice, 'key-again-1')).toEqual(c.sent);
    expect(requests).toHaveLength(2);
  });

  it('its timer never keeps the process alive, and none is left after the answer', async () => {
    const real = globalThis.setTimeout;
    const made: NodeJS.Timeout[] = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      const t = real(fn, ms, ...rest);
      if (ms === 4_321) made.push(t as unknown as NodeJS.Timeout);
      return t;
    }) as typeof setTimeout);
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    answer = c.good;
    const sending = c.make(4_321).send(c.notice, 'key-timer-1');
    expect(made.map((t) => t.hasRef())).toEqual([false]);
    await sending;
    expect(cleared).toHaveBeenCalledWith(made[0]);
  });
});

describe('the limit a client has when it is given none (T-1995)', () => {
  const never = () => new Promise<never>(() => undefined);
  const fetch = never as typeof globalThis.fetch;
  it.each<[string, () => Promise<unknown>]>([
    ['eum-sms', () => wrapEumSms({ send: never }).sendTextMessage({ DestinationPhoneNumber: PHONE, OriginationIdentity: 'p', MessageBody: TEXT, MessageType: 'TRANSACTIONAL' })],
    ['ses', () => wrapSesV2({ send: never }).sendEmail({ FromEmailAddress: MAIL, Destination: { ToAddresses: [MAIL] }, Content: { Simple: { Subject: { Data: 's' }, Body: { Html: { Data: TEXT } } } }, EmailTags: [] })],
    ['expo-push', () => new ExpoPushNotifyAdapter({ fetch, templates: { t: { title: { en: 't', he: 't' }, body: { en: 'b', he: 'b' } } } }).send(notice('push', DEVICE), 'key-default-1')],
    ['twilio', () => new TwilioNotifyAdapter({ accountSid: 'ACxxx', authToken: TOKEN, from: { sms: '+12025550100' }, fetch, templates: both('b') }).send(notice('sms', PHONE), 'key-default-1')],
    ['postmark', () => new PostmarkNotifyAdapter({ serverToken: TOKEN, from: MAIL, fetch, templates: both('b') }).send(notice('email', MAIL), 'key-default-1')],
  ])('%s: eight seconds, also over a transport that ignores its signal', async (_name, send) => {
    vi.useFakeTimers();
    const ended = vi.fn();
    const sending = send().catch(ended);
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS - 1);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await sending;
    expect(ended).toHaveBeenCalledOnce();
    expect(SEND_TIMEOUT_MS).toBe(8_000);
  });
});

describe('an AWS client whose credentials come after the limit sends nothing (T-1995)', () => {
  const late = async () => {
    await wait(LIMIT * 2);
    return { accessKeyId: 'test', secretAccessKey: 'test' };
  };
  const config = () => ({ region: 'us-east-1', endpoint: base, maxAttempts: 1, credentials: late });
  it.each<[string, () => Promise<unknown>]>([
    ['eum-sms', () => wrapEumSms(new PinpointSMSVoiceV2Client(config()), LIMIT).sendTextMessage({ DestinationPhoneNumber: PHONE, OriginationIdentity: 'p', MessageBody: TEXT, MessageType: 'TRANSACTIONAL' })],
    ['ses', () => wrapSesV2(new SESv2Client(config()), LIMIT).sendEmail({ FromEmailAddress: MAIL, Destination: { ToAddresses: [MAIL] }, Content: { Simple: { Subject: { Data: 's' }, Body: { Html: { Data: TEXT } } } }, EmailTags: [] })],
  ])('%s', async (_name, send) => {
    const e = await atLimit(() => failure(send()));
    expect(e.message).toMatch(/\btimeout\b/);
    await wait(LIMIT * 2);
    expect(requests).toEqual([]);
  });
});

describe('a question about a sent message has the same limit (T-1995)', () => {
  const byName = (name: string): Client => clients.find((c) => c.name === name)!;

  it.each(['silent', 'stalled'] as const)('a %s provider: a held message keeps the status it has, at the limit', async (how) => {
    for (const c of ['expo-push', 'twilio', 'postmark'].map(byName)) {
      [mode, answer] = ['answer', c.good];
      const adapter = c.make(LIMIT);
      const sent = await adapter.send(c.notice, 'key-status-1');
      [mode, requests] = [how, []];
      expect(await atLimit(() => adapter.getDelivery(sent.messageId)), c.name).toEqual(c.sent);
      await oneRequestCut();
    }
  });

  it.each(['silent', 'stalled'] as const)('a %s Expo: a receipt of a message it does not hold is PROVIDER_UNAVAILABLE, at the limit', async (how) => {
    mode = how;
    const e = await atLimit(() => failure(byName('expo-push').make(LIMIT).getDelivery(TICKET)));
    expect(e).toMatchObject({ name: 'NotifyError', code: 'PROVIDER_UNAVAILABLE', message: 'Expo push timeout' });
    await oneRequestCut();
  });
});
