// T-1851 (REQ-NOT-001, TST-NOT-001): the gate of member notices. A text of the night is kept in `notify.queued_notice` and sent after quiet hours; the
// address, the language and the amount's text are found when it is sent. On PGlite with the real migrations. `Recorder` keeps no keys, so a second
// send of one notice always shows here, whatever an adapter would remember.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { IdempotencyStore, NotifyError, type Channel, type Delivery, type Notification, type NotifyPort } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { FundingDetailsService } from '../me/funding-details.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { PhoneOptOutService, SYSTEM_ACTOR } from '../p2p/opt-out.ts';
import { REQUEST_DECLINED_TEMPLATE, REQUEST_RECEIVED_TEMPLATE } from '../p2p/request-notices.ts';
import { CLAIMABLE_TEMPLATE } from '../p2p/recipient-invite.ts';
import { RECEIVED_TEMPLATE } from '../p2p/send.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { noticeAmount } from './amount.ts';
import { MAX_TRIES, NoticeGate, type GateDeps, type GateNotice, type Released } from './gate.ts';
import { PostgresPreferenceStore } from './preferences.ts';

const DAY = new Date('2026-11-01T10:00:00Z'); // 12:00 in Israel
const NIGHT = new Date('2026-11-01T21:30:00Z'); // 23:30
const THREE = new Date('2026-11-02T01:00:00Z'); // 03:00
const MORNING = new Date('2026-11-02T05:00:00Z'); // 07:00
const MIN = 60_000;
/** Behind every `now` of a test, so the `now` it gives counts. */
const LONG_AGO = () => new Date(0);
const later = (d: Date, ms: number) => new Date(d.getTime() + ms);

class Recorder implements NotifyPort {
  readonly sent: (Notification & { key: string })[] = [];
  readonly asked: string[] = [];
  answer: (n: Notification, key: string) => Partial<Delivery> | Error | Promise<Partial<Delivery>> = () => ({ status: 'sent' });
  async send(n: Notification, key: string): Promise<Delivery> {
    this.asked.push(key);
    const a = await this.answer(n, key);
    if (a instanceof Error) throw a;
    if (a.status !== 'failed') this.sent.push({ ...n, key });
    return { messageId: `m-${this.asked.length}`, channel: n.channel, status: 'sent', ...a };
  }
  getDelivery(): Promise<Delivery> {
    throw new Error('not used');
  }
}

let db: TestDatabase;
let identity: PostgresIdentityRepository;
let prefs: PostgresPreferenceStore;
let optOuts: PhoneOptOutService;
let port: Recorder;
let gate: NoticeGate;
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const newGate = (extra: Partial<GateDeps> = {}) => new NoticeGate({ db, identity, port, optOuts, clock: LONG_AGO, ...extra });

beforeAll(async () => {
  db = await createTestDatabase();
  identity = new PostgresIdentityRepository(db, pii);
  prefs = new PostgresPreferenceStore(db);
  optOuts = new PhoneOptOutService({ db, pii, audit: new AuditService(db) });
}, 60_000);
afterAll(() => db.close());
beforeEach(async () => {
  await db.query('truncate notify.queued_notice');
  port = new Recorder();
  gate = newGate();
});

let phones = 0;
async function member(o: { phone?: string; devices?: number } = {}): Promise<string> {
  const partyId = uuidv7();
  await identity.createUser({ partyId, phone: o.phone ?? `+97250${String(1_000_000 + ++phones)}`, status: 'active', roles: [], createdAt: DAY.toISOString() });
  for (let i = 1; i <= (o.devices ?? 0); i += 1) await identity.upsertDevice({ partyId, deviceId: `d${i}`, firstSeenAt: later(DAY, i).toISOString(), lastSeenAt: DAY.toISOString(), pushToken: `ExponentPushToken[${phones}-${i}]` });
  return partyId;
}
const phoneOf = async (partyId: string) => (await identity.findUser(partyId))!.phone;
/** What a push key gets for a device: its id and a short hash of its token (T-2175). */
const deviceKey = async (partyId: string, deviceId: string) => `${deviceId}:${sha256Url((await identity.listDevices(partyId)).find((d) => d.deviceId === deviceId)!.pushToken!).slice(0, 16)}`;
const setPhone = (partyId: string, phone: string) => db.query('update identity.user_account set phone_sealed = $2, phone_index = $3 where party_id = $1', [partyId, pii.seal(phone, 'identity.user_account.phone'), pii.index(phone, 'identity.user_account.phone')]);

const text = (o: Partial<GateNotice> = {}): GateNotice => ({ channel: 'sms', template: 'money.p2p_received', category: 'money', data: { transferId: uuidv7() }, amount: money(123_450n, 'USD'), ...o });
let keys = 0;
const newKey = () => `notice-${++keys}`;
interface Row {
  id: string;
  asked_at: Date | null;
  state: string;
  data: unknown;
  amount_minor: string | null;
  currency: string | null;
  attempts: number;
  release_at: Date;
  done_at: Date | null;
}
const rows = async () => (await db.query<Row>('select * from notify.queued_notice order by created_at, id')).rows;
const outcomes = async (now: Date, limit = 50) => (await gate.release(now, limit)).map((r) => r.outcome);

describe('NoticeGate.send (REQ-NOT-001)', () => {
  it("outside quiet hours it is sent at once, in the member's language with the amount formatted", async () => {
    const [en, he] = [await member(), await member()];
    await prefs.set(he, { language: 'he' }, DAY);
    const n = text();
    expect(await gate.send(en, n, 'k-en', DAY)).toEqual({ action: 'sent' });
    expect(await gate.send(he, n, 'k-he', DAY)).toEqual({ action: 'sent' });
    expect(port.sent).toEqual([
      { channel: 'sms', to: await phoneOf(en), template: 'money.p2p_received', locale: 'en', data: { ...n.data, amount: '$1,234.50' }, category: 'money', key: 'k-en' },
      { channel: 'sms', to: await phoneOf(he), template: 'money.p2p_received', locale: 'he', data: { ...n.data, amount: '\u20671,234.50\u00a0$\u2069' }, category: 'money', key: 'k-he' },
    ]);
  });

  it('in quiet hours a text is stored and nothing is sent', async () => {
    const p = await member();
    expect(await gate.send(p, text(), newKey(), NIGHT)).toEqual({ action: 'queued', releaseAt: MORNING.toISOString() });
    expect(port.asked).toEqual([]);
    expect(await rows()).toMatchObject([{ state: 'queued', attempts: 0, release_at: MORNING, done_at: null, currency: 'USD' }]);
    expect(BigInt((await rows())[0]!.amount_minor!)).toBe(123_450n);
    expect(await outcomes(later(MORNING, -1))).toEqual([]);
    expect(await outcomes(MORNING)).toEqual(['sent']);
    expect(port.sent).toMatchObject([{ to: await phoneOf(p), data: { amount: '$1,234.50' } }]);
  });

  it.each(['email', 'whatsapp'] as const)('in quiet hours an %s notice waits too', async (channel) => {
    expect(await gate.send(await member(), text({ channel }), newKey(), NIGHT)).toMatchObject({ action: 'queued' });
    expect(port.asked).toEqual([]);
  });

  it('a push at 23:30 is sent at once and never stored, and the table refuses one', async () => {
    const p = await member({ devices: 1 });
    expect(await gate.send(p, text({ channel: 'push' }), 'k-push', NIGHT)).toEqual({ action: 'sent' });
    expect(port.sent).toMatchObject([{ channel: 'push', key: `k-push:${await deviceKey(p, 'd1')}` }]);
    expect(await rows()).toEqual([]);
    await expect(insertRaw({ channel: 'push' })).rejects.toMatchObject({ code: '23514' });
  });

  it('security and emergency are sent at 03:00 to a member who opted out of everything else, and the table refuses them', async () => {
    const p = await member({ devices: 1 });
    await prefs.set(p, { optOut: ['money', 'service', 'marketing'], channels: { security: ['email'], emergency: [] } }, DAY);
    for (const category of ['security', 'emergency'] as const) {
      for (const channel of ['sms', 'push'] as const) expect(await gate.send(p, { channel, category, template: `a.${category}`, data: {} }, newKey(), THREE)).toEqual({ action: 'sent' });
      await expect(insertRaw({ category })).rejects.toMatchObject({ code: '23514' });
    }
    expect(port.sent).toHaveLength(4);
    expect(await gate.send(p, text(), newKey(), THREE)).toEqual({ action: 'suppressed', reason: 'opted_out' });
    expect(await rows()).toEqual([]);
  });

  it('a security message the provider did not take is an error for its sender, and it names no address', async () => {
    const p = await member();
    port.answer = (n) => new NotifyError('PROVIDER_UNAVAILABLE', `down for ${n.to}`);
    const e = await gate.send(p, { channel: 'sms', category: 'security', template: 'a.b', data: {} }, newKey(), THREE).catch((x: unknown) => x);
    expect(e).toMatchObject({ name: 'NotifyError', code: 'PROVIDER_UNAVAILABLE' });
    expect(String(e)).not.toContain(await phoneOf(p));
    expect(await rows()).toEqual([]);
  });

  it('a refusal for good is `dropped`, for a security message too: told from a send, and not an error, which asks for another try', async () => {
    const p = await member({ devices: 1 });
    const final: (() => Partial<Delivery> | Error)[] = [
      () => new NotifyError('VALIDATION_FAILED', 'no such template'),
      () => new NotifyError('UNSUPPORTED_CHANNEL', 'no such channel'),
      () => ({ status: 'failed', failureCode: 'INVALID_RECIPIENT' }),
      () => ({ status: 'failed', failureCode: 'UNSUBSCRIBED' }),
    ];
    for (const answer of final) for (const category of ['security', 'emergency'] as const) for (const channel of ['sms', 'push'] as const) {
      port.answer = answer;
      expect(await gate.send(p, { channel, category, template: 'a.b', data: {} }, newKey(), THREE)).toEqual({ action: 'dropped' });
    }
    // A failure that can pass is the error.
    port.answer = () => ({ status: 'failed', failureCode: 'RATE_LIMITED' });
    await expect(gate.send(p, { channel: 'sms', category: 'security', template: 'a.b', data: {} }, newKey(), THREE)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('a `now` that is behind the clock is not used: the row is not due while its own send runs, and quiet hours are those of the present', async () => {
    const p = await member();
    const present = later(DAY, 30 * MIN);
    const late = newGate({ clock: () => present });
    // Another worker looks for due notices while the provider is asked.
    const meanwhile: unknown[] = [];
    port.answer = async () => {
      meanwhile.push(...(await db.query('select 1 from notify.queued_notice where state = $1 and release_at <= $2', ['queued', present])).rows);
      return { status: 'sent' };
    };
    expect(await late.send(p, text(), newKey(), DAY)).toEqual({ action: 'sent' });
    const answer = port.answer;
    port.answer = () => new NotifyError('PROVIDER_UNAVAILABLE', 'down');
    await gate.send(p, text(), newKey(), DAY);
    port.answer = answer;
    expect((await late.release(later(DAY, 5 * MIN), 10)).map((r) => r.outcome)).toEqual(['sent']);
    expect(port.asked).toHaveLength(3);
    expect(meanwhile).toEqual([]);
    expect(await newGate({ clock: () => NIGHT }).send(p, text(), newKey(), DAY)).toEqual({ action: 'queued', releaseAt: MORNING.toISOString() });
  });

  it('a closed member who is not erased still gets a text', async () => {
    const p = await member();
    await identity.setUserStatus(p, 'closed');
    expect(await gate.send(p, text(), newKey(), DAY)).toEqual({ action: 'sent' });
  });

  it('a member with two devices gets one push each', async () => {
    const p = await member({ devices: 2 });
    await identity.upsertDevice({ partyId: p, deviceId: 'no-token', firstSeenAt: DAY.toISOString(), lastSeenAt: DAY.toISOString() });
    await gate.send(p, text({ channel: 'push' }), 'k-two', DAY);
    expect(port.sent.map((n) => n.key)).toEqual([`k-two:${await deviceKey(p, 'd1')}`, `k-two:${await deviceKey(p, 'd2')}`]);
    expect(new Set(port.sent.map((n) => n.to)).size).toBe(2);
  });

  it('one device that fails leaves the other its push; when none took it the sender hears of it, and a final refusal is a drop', async () => {
    const p = await member({ devices: 2 });
    const down = new NotifyError('PROVIDER_UNAVAILABLE', 'down');
    port.answer = (_n, key) => (key.includes(':d1:') ? down : { status: 'queued' });
    expect(await gate.send(p, text({ channel: 'push' }), 'k-one', DAY)).toEqual({ action: 'sent' });
    port.answer = () => down;
    await expect(gate.send(p, text({ channel: 'push' }), 'k-none', DAY)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    port.answer = () => ({ status: 'failed', failureCode: 'INVALID_RECIPIENT' });
    expect(await gate.send(p, text({ channel: 'push' }), 'k-final', DAY)).toEqual({ action: 'dropped' });
  });

  it('two devices are asked for before either has answered, each under its own key, and one that fails leaves the other its push (T-2007)', async () => {
    const answers: ((d: Partial<Delivery> | Error) => void)[] = [];
    port.answer = () => new Promise((resolve) => answers.push(resolve as (d: Partial<Delivery> | Error) => void));
    const p = await member({ devices: 2 });
    const told = gate.send(p, text({ channel: 'push' }), 'both', DAY);
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    expect([...port.asked].sort()).toEqual([`both:${await deviceKey(p, 'd1')}`, `both:${await deviceKey(p, 'd2')}`]);
    answers[0]!(new NotifyError('PROVIDER_UNAVAILABLE', 'down'));
    answers[1]!({ status: 'sent' });
    expect(await told).toEqual({ action: 'sent' });
    expect(port.sent.map((n) => n.key)).toEqual([port.asked[1]]);
  });

  it('a device with a new token is asked anew under the same key, and the same token is told once (T-2175)', async () => {
    const p = await member({ devices: 1 });
    const first = (await identity.listDevices(p))[0]!.pushToken!;
    // A provider that answers a repeated key from its store, as an adapter does.
    const store = new IdempotencyStore<Delivery>();
    const remembering: NotifyPort = { send: (n, k) => store.run(k, () => port.send(n, k)), getDelivery: () => port.getDelivery() };
    const kept = newGate({ port: remembering });
    port.answer = (n) => (n.to === first ? { status: 'failed', failureCode: 'INVALID_RECIPIENT' } : { status: 'sent' });
    expect(await kept.send(p, text({ channel: 'push' }), 'k-token', DAY)).toEqual({ action: 'dropped' });
    const second = `${first}-new`;
    await identity.upsertDevice({ partyId: p, deviceId: 'd1', firstSeenAt: DAY.toISOString(), lastSeenAt: DAY.toISOString(), pushToken: second });
    expect(await kept.send(p, text({ channel: 'push' }), 'k-token', DAY)).toEqual({ action: 'sent' });
    expect(await kept.send(p, text({ channel: 'push' }), 'k-token', DAY)).toEqual({ action: 'sent' });
    expect(port.sent.map((n) => n.to)).toEqual([second]);
    expect(port.asked).toHaveLength(2);
    expect(port.asked.join()).not.toContain('PushToken');
  });

  it('a member with no address is dropped, not retried', async () => {
    const p = await member();
    expect(await gate.send(p, text({ channel: 'push' }), newKey(), DAY)).toEqual({ action: 'dropped' });
    expect(await gate.send(uuidv7(), text(), newKey(), DAY)).toEqual({ action: 'dropped' });
    expect(await gate.send(uuidv7(), text(), newKey(), NIGHT)).toMatchObject({ action: 'queued' });
    expect(await outcomes(MORNING)).toEqual(['dropped']);
    expect(await outcomes(later(MORNING, 24 * 60 * MIN))).toEqual([]);
    expect(port.asked).toEqual([]);
  });

  it('the same key never sends twice, before or after release', async () => {
    const p = await member();
    const n = text();
    // Queued: asked again at night and in the day before its release.
    const first = await gate.send(p, n, 'k-same', NIGHT);
    expect(await gate.send(p, n, 'k-same', THREE)).toEqual(first);
    expect(await gate.send(p, n, 'k-same', later(MORNING, MIN))).toEqual(first);
    // Also when a new notice would be suppressed: the opt-out counts at the release.
    await prefs.set(p, { optOut: ['money'] }, THREE);
    expect(await gate.send(p, n, 'k-same', THREE)).toEqual(first);
    await prefs.set(p, { optOut: [] }, THREE);
    expect(await rows()).toHaveLength(1);
    expect(await outcomes(MORNING)).toEqual(['sent']);
    // Sent: by day, at night, from a new process.
    for (const at of [DAY, THREE, later(MORNING, MIN)]) expect(await newGate().send(p, n, 'k-same', at)).toEqual({ action: 'sent' });
    expect(port.asked).toEqual(['k-same']);
    // Sent at once by day, asked again at night: not stored a second time.
    await gate.send(p, n, 'k-day', later(NIGHT, -60 * MIN));
    expect(await newGate().send(p, n, 'k-day', NIGHT)).toEqual({ action: 'sent' });
    expect(await outcomes(later(MORNING, 60 * MIN))).toEqual([]);
    expect(port.asked).toEqual(['k-same', 'k-day']);
    // Dropped: the first answer, although the member could be reached now.
    const gone = uuidv7();
    await gate.send(gone, n, 'k-gone', DAY);
    await identity.createUser({ partyId: gone, phone: '+972509999991', status: 'active', roles: [], createdAt: DAY.toISOString() });
    expect(await gate.send(gone, n, 'k-gone', DAY)).toEqual({ action: 'dropped' });
    expect(port.asked).toHaveLength(2);
  });

  it('two calls at once with one key send one text', async () => {
    const p = await member();
    const n = text();
    await Promise.all([gate.send(p, n, 'k-both', DAY), newGate().send(p, n, 'k-both', DAY)]);
    expect(port.asked).toEqual(['k-both']);
    expect(await rows()).toHaveLength(1);
  });

  it('data that looks like an address or a token, is too long or states money is refused, at any hour and with nothing stored or repeated in the error', async () => {
    const p = await member();
    const bad: Record<string, string>[] = [
      { note: '+972501234567' }, { note: 'call 050-123-4567 now' }, { note: '(212) 555-0100 12' }, { note: 'dana@example.com' }, { t: 'ExponentPushToken[abc]' },
      { t: 'eyJhbGciOi.eyJzdWIi.c2ln' }, { t: 'A'.repeat(43) }, { inviteUrl: 'https://zuz.example/i/ab12' }, { '+972501234567': 'x' },
      { text: 'word '.repeat(500) }, { amount: '$5.00' }, { currency: 'USD' }, { totalMinor: '500' },
    ];
    for (const data of bad) for (const at of [DAY, NIGHT]) {
      const e = await gate.send(p, text({ data }), newKey(), at).catch((x: unknown) => x);
      expect(e, JSON.stringify(data)).toMatchObject({ code: 'VALIDATION_FAILED' });
      for (const v of Object.values(data)) expect(String(e)).not.toContain(v);
    }
    for (const key of ['', 'k'.repeat(301), 'n:+972501234567', 'n:dana@example.com', 'n:ExponentPushToken[a]']) await expect(gate.send(p, text(), key, NIGHT), key).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(gate.send(p, text({ template: 'a b' }), newKey(), NIGHT)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(gate.send(p, text({ amount: money(-1n, 'USD') }), newKey(), NIGHT)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await rows()).toEqual([]);
    expect(port.asked).toEqual([]);
  });

  it('money written as text is refused under any name, in both languages and both orders', async () => {
    const p = await member();
    const usd = money(123_450n, 'USD');
    const ils = money(5_000n, 'ILS');
    const written = [
      noticeAmount(usd, 'en'), noticeAmount(usd, 'he'), noticeAmount(ils, 'en'), noticeAmount(ils, 'he'), `You got ${noticeAmount(ils, 'he')} today`,
      '$5', '5$', '$ 5', '-$5', '$-5', '\u20ac20', 'US$20', '50 USD', 'USD 50', 'usd50', '50.00 ILS', 'NIS 50', '\u206650\u2069 \u20aa', '\u20aa\u00a050', '50 dollars', '50 shekels',
      '50 \u05e9\u05f4\u05d7', '50 \u05e9"\u05d7', '50 \u05e9\u05e7\u05dc', '50 \u05d3\u05d5\u05dc\u05e8',
    ];
    for (const total of written) for (const at of [DAY, NIGHT]) {
      const e = await gate.send(p, text({ data: { total } }), newKey(), at).catch((x: unknown) => x);
      expect(e, total).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(String(e)).not.toContain(total);
    }
    expect(await rows()).toEqual([]);
    expect(port.asked).toEqual([]);
  });

  it('the data of the notices sent today passes', async () => {
    const p = await member();
    for (const data of [{ transferId: uuidv7(), reason: 'account_closed' }, { membershipId: uuidv7(), retryDays: '1, 3, 5, 7', termEnd: '2027-08-31' }, { at: NIGHT.toISOString() }, { inviteId: uuidv7() }, { name: 'רבקה' }, { leftPct: '12', iccidLast4: '4821' }, { reason: 'CURRENCY_UNSUPPORTED' }, { days: '3', count: '1,200' }, { note: 'usdc_2 tails 5' }, { note: '15 Nisan' }, { note: '\u05de\u05e9\u05e7\u05dc 5' }, {}]) {
      expect(await gate.send(p, text({ data }), newKey(), NIGHT)).toMatchObject({ action: 'queued' });
    }
  });
});

const insertRaw = (o: { channel?: Channel; category?: string; state?: string; data?: string; done?: Date | null; amount?: bigint | null; currency?: string | null }) =>
  db.query(
    `insert into notify.queued_notice (id, party_id, channel, template, category, data, amount_minor, currency, idempotency_key, release_at, give_up_at, state, created_at, done_at)
     values ($1, $1, $2, 'a.b', $3, $4, $5, $6, $10, $7, $7, $8, $7, $9)`,
    [uuidv7(), o.channel ?? 'sms', o.category ?? 'money', o.data ?? '{}', o.amount?.toString() ?? null, o.currency ?? null, NIGHT, o.state ?? 'queued', o.done ?? null, newKey()],
  );

describe('NoticeGate.release (REQ-NOT-001)', () => {
  const queue = async (partyId: string, n = text(), key = newKey()) => {
    expect(await gate.send(partyId, n, key, NIGHT)).toMatchObject({ action: 'queued' });
    return key;
  };

  it('a restart loses nothing: a new gate releases it, under the key it had', async () => {
    const key = await queue(await member());
    port = new Recorder();
    const [released] = await newGate().release(MORNING, 10);
    expect(released).toEqual({ id: (await rows())[0]!.id, template: 'money.p2p_received', outcome: 'sent' });
    expect(port.sent.map((n) => n.key)).toEqual([key]);
  });

  it('a phone changed meanwhile gets the message, the old one does not', async () => {
    const p = await member();
    await queue(p);
    await setPhone(p, '+972528888888');
    await outcomes(MORNING);
    expect(port.sent.map((n) => n.to)).toEqual(['+972528888888']);
  });

  it('an opt-out made meanwhile drops it', async () => {
    const [a, b, c] = [await member(), await member(), await member()];
    for (const p of [a, b, c]) await queue(p);
    await prefs.set(a, { optOut: ['money'] }, THREE);
    await prefs.set(b, { channels: { money: ['push'] } }, THREE);
    await prefs.set(c, { optOut: ['marketing'] }, THREE);
    expect((await outcomes(MORNING)).sort()).toEqual(['dropped', 'dropped', 'sent']);
    expect(port.sent.map((n) => n.to)).toEqual([await phoneOf(c)]);
  });

  it('a language changed meanwhile is used', async () => {
    const p = await member();
    await queue(p);
    await prefs.set(p, { language: 'he' }, THREE);
    await outcomes(MORNING);
    expect(port.sent).toMatchObject([{ locale: 'he', data: { amount: '\u20671,234.50\u00a0$\u2069' } }]);
  });

  it('a notice that falls in new quiet hours is moved to their end, and the move is not a try', async () => {
    const p = await member();
    await queue(p);
    await prefs.set(p, { quietHours: { start: '22:00', end: '09:30' } }, THREE);
    expect(await outcomes(MORNING)).toEqual(['moved']);
    const until = new Date('2026-11-02T07:30:00Z');
    expect(await rows()).toMatchObject([{ state: 'queued', attempts: 0, release_at: until }]);
    expect(await outcomes(later(until, -1))).toEqual([]);
    expect(await outcomes(until)).toEqual(['sent']);
  });

  it('a provider failure retries, then drops after 8 tries', async () => {
    const key = await queue(await member());
    port.answer = () => new NotifyError('PROVIDER_UNAVAILABLE', 'down');
    let at = MORNING;
    const waits: number[] = [];
    for (let i = 1; i < MAX_TRIES; i += 1) {
      expect(await outcomes(at), `try ${i}`).toEqual(['failed']);
      const next = (await rows())[0]!.release_at;
      expect(await outcomes(later(next, -1))).toEqual([]);
      waits.push((next.getTime() - at.getTime()) / MIN);
      at = next;
    }
    expect(waits).toEqual([5, 10, 20, 40, 80, 160, 320]);
    expect(await outcomes(at)).toEqual(['dropped']);
    expect(port.asked).toEqual(Array.from({ length: 8 }, () => key));
    expect(await outcomes(later(at, 48 * 60 * MIN))).toEqual([]);
  });

  it('a failure at once by day is kept and sent later, under the same key', async () => {
    port.answer = () => new NotifyError('PROVIDER_UNAVAILABLE', 'down');
    const p = await member();
    expect(await gate.send(p, text(), 'k-late', DAY)).toEqual({ action: 'queued', releaseAt: later(DAY, 5 * MIN).toISOString() });
    port.answer = () => ({ status: 'sent' });
    expect(await outcomes(later(DAY, 5 * MIN))).toEqual(['sent']);
    expect(port.asked).toEqual(['k-late', 'k-late']);
  });

  it('a failure the provider answered is asked again under a key of its own, since an adapter keeps its answer to the first; a final one drops', async () => {
    const answered = new Map<string, Partial<Delivery>>();
    let now: Partial<Delivery> = { status: 'failed', failureCode: 'RATE_LIMITED' };
    port.answer = (_n, key) => answered.get(key) ?? (answered.set(key, now), now);
    const key = await queue(await member());
    expect(await outcomes(MORNING)).toEqual(['failed']);
    now = { status: 'sent' };
    expect(await outcomes(later(MORNING, 5 * MIN))).toEqual(['sent']);
    expect(port.asked).toEqual([key, key, `${key}:r1`]);
    answered.clear();
    now = { status: 'failed', failureCode: 'UNSUBSCRIBED' };
    await gate.send(await member(), text(), newKey(), later(NIGHT, 24 * 60 * MIN));
    expect(await outcomes(later(MORNING, 24 * 60 * MIN))).toEqual(['dropped']);
  });

  it('a notice first due 48 hours ago is dropped unsent', async () => {
    const [a, b] = [await member(), await member()];
    await queue(a);
    expect(await outcomes(later(MORNING, 48 * 60 * MIN))).toEqual(['dropped']);
    await queue(b);
    await prefs.set(b, { quietHours: { start: '00:00', end: '00:00' } }, THREE);
    expect(await outcomes(later(MORNING, 48 * 60 * MIN - 1))).toEqual(['sent']);
    expect(port.sent.map((n) => n.to)).toEqual([await phoneOf(b)]);
  });

  it('a process stopped between the claim and the settle leaves the notice due again after the wait, with the same key', async () => {
    const key = await queue(await member());
    // The provider takes it and the process ends before the row is settled.
    const stopped = newGate({ db: { transaction: db.transaction, query: (t, v) => (/set state/.test(t) ? Promise.reject(new Error('stopped')) : db.query(t, v)) } });
    expect((await stopped.release(MORNING, 10)).map((r) => r.outcome)).toEqual(['failed']);
    expect(await rows()).toMatchObject([{ state: 'queued', attempts: 1, release_at: later(MORNING, 5 * MIN) }]);
    expect(await outcomes(later(MORNING, 5 * MIN - 1))).toEqual([]);
    expect(await outcomes(later(MORNING, 5 * MIN))).toEqual(['sent']);
    expect(port.asked).toEqual([key, key]);
  });

  it('a stop at every claim still ends: the ninth claim drops it unsent', async () => {
    await queue(await member());
    await db.query('update notify.queued_notice set attempts = 8');
    expect(await outcomes(MORNING)).toEqual(['dropped']);
    expect(port.asked).toEqual([]);
  });

  it('an outcome written late: a send is recorded, a refusal does not end what a later claim holds', async () => {
    // While the provider is asked the wait runs out and a second worker claims the row.
    const during = (d: Partial<Delivery>) => async () => {
      await db.query('update notify.queued_notice set attempts = attempts + 1');
      return d;
    };
    await queue(await member());
    port.answer = during({ status: 'failed', failureCode: 'UNSUBSCRIBED' });
    // The answer is what the row says: another claim holds it, so it is still queued.
    expect(await outcomes(MORNING, 1)).toEqual(['failed']);
    expect(await rows()).toMatchObject([{ state: 'queued', attempts: 2 }]);
    port.answer = during({ status: 'sent' });
    expect(await outcomes(later(MORNING, 5 * MIN), 1)).toEqual(['sent']);
    expect(await rows()).toMatchObject([{ state: 'sent' }]);
    // Ended by the other worker while this one was refused.
    await queue(await member());
    port.answer = async () => {
      await db.query(`update notify.queued_notice set state = 'sent', data = '{}', amount_minor = null, currency = null, done_at = $1 where state = 'queued'`, [MORNING]);
      return { status: 'failed', failureCode: 'UNSUBSCRIBED' };
    };
    expect(await outcomes(MORNING, 1)).toEqual(['sent']);
  });

  it('a move written late does not undo a later claim, and is not told as a move', async () => {
    const p = await member();
    await queue(p);
    await prefs.set(p, { quietHours: { start: '22:00', end: '09:30' } }, THREE);
    const raced = newGate({ identity: { listDevices: (id) => identity.listDevices(id), findUser: async (id) => (await db.query('update notify.queued_notice set attempts = attempts + 1'), identity.findUser(id)) } });
    expect((await raced.release(MORNING, 1)).map((r) => r.outcome)).toEqual(['failed']);
    expect(await rows()).toMatchObject([{ attempts: 2, release_at: later(MORNING, 5 * MIN) }]);
  });

  it('a run takes no more than its limit, oldest first, and starts no new notice after a minute', async () => {
    for (let i = 0; i < 4; i += 1) await queue(await member(), text({ template: `t.${i}` }));
    await db.query(`update notify.queued_notice set release_at = release_at - (4 - substr(template, 3)::int) * interval '1 minute'`);
    expect((await gate.release(MORNING, 2)).map((r) => r.template)).toEqual(['t.0', 't.1']);
    let clock = 0;
    const slow = newGate({ elapsedMs: () => (clock += 40_000) });
    expect((await slow.release(MORNING, 10)).map((r) => r.template)).toEqual(['t.2']);
    expect(await outcomes(MORNING)).toEqual(['sent']);
  });

  it('one notice whose read fails does not stop the others', async () => {
    const [a, b] = [await member(), await member()];
    await queue(a);
    await queue(b);
    const part = newGate({ identity: { listDevices: (id) => identity.listDevices(id), findUser: (id) => (id === a ? Promise.reject(new Error('down')) : identity.findUser(id)) } });
    expect((await part.release(MORNING, 10)).map((r) => r.outcome).sort()).toEqual(['failed', 'sent']);
  });

  it('a finished row holds no data', async () => {
    const [a, b] = [await member(), await member()];
    await queue(a);
    await queue(b);
    await prefs.set(b, { optOut: ['money'] }, THREE);
    await outcomes(MORNING);
    await gate.send(a, text(), newKey(), later(MORNING, MIN));
    const all = await rows();
    expect(all.map((r) => r.state).sort()).toEqual(['dropped', 'sent', 'sent']);
    for (const r of all) expect(r).toMatchObject({ data: {}, amount_minor: null, currency: null, done_at: expect.any(Date) });
    // The table holds to it as well, and takes a row that keeps to it.
    await insertRaw({});
    await insertRaw({ state: 'dropped', done: DAY });
    await expect(insertRaw({ state: 'sent', done: DAY, data: '{"a":"b"}' })).rejects.toMatchObject({ code: '23514' });
    await expect(insertRaw({ state: 'dropped', done: DAY, amount: 5n, currency: 'USD' })).rejects.toMatchObject({ code: '23514' });
    await expect(insertRaw({ state: 'sent', done: null })).rejects.toMatchObject({ code: '23514' });
    await expect(insertRaw({ amount: 5n })).rejects.toMatchObject({ code: '23514' });
    await expect(insertRaw({ amount: -5n, currency: 'USD' })).rejects.toMatchObject({ code: '23514' });
    await expect(insertRaw({ data: JSON.stringify({ a: 'x'.repeat(4096) }) })).rejects.toMatchObject({ code: '23514' });
  });

  it('the row holds no address or token, asserted over every column', async () => {
    const p = await member({ devices: 2 });
    const phone = await phoneOf(p);
    await queue(p);
    await gate.send(p, text({ channel: 'push' }), newKey(), NIGHT);
    const check = async () => {
      const all = await rows();
      expect(all).toHaveLength(1);
      expect(Object.keys(all[0]!)).toHaveLength(16);
      const whole = JSON.stringify(all);
      for (const s of [phone, phone.slice(1), phone.slice(-7), 'PushToken', '@', '$', '1,234.50', '1234.50']) expect(whole).not.toContain(s);
    };
    await check();
    port.answer = (n) => new NotifyError('PROVIDER_UNAVAILABLE', `down for ${n.to}`);
    await outcomes(MORNING);
    await check();
    port.answer = () => ({ status: 'sent' });
    await outcomes(later(MORNING, 5 * MIN));
    await check();
  });

  it("an erased member's notice is dropped", async () => {
    const p = await member({ devices: 1 });
    await queue(p);
    await prefs.set(p, { quietHours: { start: '22:00', end: '10:00' } }, THREE);
    await identity.setUserStatus(p, 'closed');
    await db.query('select identity.erase_closed_party($1::uuid, $2::bytea, $3::bytea)', [p, randomBytes(32), pii.seal('', 'identity.user_account.phone')]);
    // At its first release, not moved on by quiet hours chosen before the erasure.
    expect(await outcomes(MORNING)).toEqual(['dropped']);
    expect(await rows()).toMatchObject([{ state: 'dropped', data: {}, amount_minor: null }]);
    expect(await gate.send(p, text({ channel: 'push' }), newKey(), DAY)).toEqual({ action: 'dropped' });
    expect(port.asked).toEqual([]);
  });

  it('the gate works with the rights of the service role, which deletes a finished row and is refused a queued one', async () => {
    const p = await member();
    await db.asRole('club_app', async () => {
      await gate.send(p, text(), newKey(), NIGHT);
      await expect(db.query('delete from notify.queued_notice')).rejects.toThrow('a queued notice is never deleted');
      expect(await rows()).toHaveLength(1);
      expect(await outcomes(MORNING)).toEqual(['sent']);
      // It ended at 07:00: not yet 90 days later, and then more than that.
      const days = (n: number) => later(MORNING, n * 86_400_000);
      expect(await gate.purge(days(90))).toBe(0);
      expect(await gate.purge(later(days(90), 1))).toBe(1);
      expect(await rows()).toEqual([]);
    });
  });
});

describe('a release asks again (T-2007)', () => {
  const STORED = [
    text({ template: RECEIVED_TEMPLATE }),
    text({ template: REQUEST_RECEIVED_TEMPLATE, data: { requestId: uuidv7() } }),
    text({ template: REQUEST_DECLINED_TEMPLATE, data: { requestId: uuidv7() } }),
    { channel: 'sms', template: CLAIMABLE_TEMPLATE, category: 'service', data: { inviteId: uuidv7() } } satisfies GateNotice,
  ];
  const REQUEST = STORED[1]!;
  const queue = async (partyId: string, n: GateNotice = REQUEST) => expect(await gate.send(partyId, n, newKey(), NIGHT)).toMatchObject({ action: 'queued' });
  const listed = async (partyId: string) => optOuts.record(await phoneOf(partyId), SYSTEM_ACTOR, THREE);
  const DROPPED = { state: 'dropped', data: {}, amount_minor: null, currency: null, done_at: expect.any(Date) as Date };

  it('a request text of 23:30 is dropped at 07:00 when the number joined the opt-out list at 03:00, and holds nothing after', async () => {
    const [off, other] = [await member(), await member()];
    await queue(off);
    await listed(off);
    expect(await outcomes(MORNING)).toEqual(['dropped']);
    expect(port.asked).toEqual([]);
    expect(await rows()).toMatchObject([DROPPED]);
    // Another member's goes.
    await queue(other);
    expect(await outcomes(MORNING)).toEqual(['sent']);
  });

  it.each(STORED.map((n) => [n.template, n] as const))('a %s text is dropped when the account closed at 03:00', async (_template, n) => {
    const p = await member();
    await queue(p, n);
    await identity.setUserStatus(p, 'closed');
    expect(await outcomes(MORNING)).toEqual(['dropped']);
    expect(port.asked).toEqual([]);
    expect(await rows()).toMatchObject([DROPPED]);
  });

  it('the texts whose sender does not ask the list go to a number on it: a received payment, a declined request, a claimable invite', async () => {
    const asked = vi.spyOn(optOuts, 'isOptedOut');
    const p = await member();
    await listed(p);
    const others = STORED.filter((n) => n !== REQUEST);
    for (const n of others) await queue(p, n);
    expect(await outcomes(MORNING)).toEqual(['sent', 'sent', 'sent']);
    expect(port.sent.map((n) => n.template).sort()).toEqual(others.map((n) => n.template).sort());
    expect(asked).not.toHaveBeenCalled();
    asked.mockRestore();
  });

  it('a phone changed overnight is the one asked about and used, read once', async () => {
    const [oldListed, newListed] = [await member(), await member()];
    await queue(oldListed);
    await queue(newListed);
    await listed(oldListed);
    await setPhone(oldListed, '+972527777771');
    await setPhone(newListed, '+972527777772');
    await listed(newListed);
    const reads: string[] = [];
    gate = newGate({ identity: { listDevices: (id) => identity.listDevices(id), findUser: (id) => (reads.push(id), identity.findUser(id)) } });
    expect((await outcomes(MORNING)).sort()).toEqual(['dropped', 'sent']);
    expect(port.sent.map((n) => n.to)).toEqual(['+972527777771']);
    expect(reads.sort()).toEqual([oldListed, newListed].sort());
  });

  it('a listed number and a closed account are dropped before a move to new quiet hours', async () => {
    const [off, gone] = [await member(), await member()];
    for (const p of [off, gone]) {
      await queue(p);
      await prefs.set(p, { quietHours: { start: '22:00', end: '09:30' } }, THREE);
    }
    await listed(off);
    await identity.setUserStatus(gone, 'closed');
    expect(await outcomes(MORNING)).toEqual(['dropped', 'dropped']);
  });

  it('a notice the provider did not take is asked about again at its second try, one first tried by day too', async () => {
    const [night, day, closed] = [await member(), await member(), await member()];
    await queue(night);
    port.answer = () => new NotifyError('PROVIDER_UNAVAILABLE', 'down');
    expect(await outcomes(MORNING)).toEqual(['failed']);
    for (const p of [day, closed]) expect(await gate.send(p, REQUEST, newKey(), MORNING)).toMatchObject({ action: 'queued' });
    port.answer = () => ({ status: 'sent' });
    await listed(night);
    await listed(day);
    await identity.setUserStatus(closed, 'closed');
    port.asked.length = 0;
    expect(await outcomes(later(MORNING, 5 * MIN))).toEqual(['dropped', 'dropped', 'dropped']);
    expect(port.asked).toEqual([]);
  });

  it.each(['the list', 'the account'])('%s that cannot be read leaves the notice queued with its data, and the next run sends it once', async (what) => {
    const p = await member();
    await queue(p);
    const down = () => Promise.reject(new Error('down'));
    const part = newGate(what === 'the list' ? { optOuts: { isOptedOut: down } } : { identity: { listDevices: (id) => identity.listDevices(id), findUser: down } });
    expect((await part.release(MORNING, 10)).map((r) => r.outcome)).toEqual(['failed']);
    expect(port.asked).toEqual([]);
    const [kept] = await rows();
    expect(kept).toMatchObject({ state: 'queued', attempts: 1, data: REQUEST.data, currency: 'USD', release_at: later(MORNING, 5 * MIN) });
    expect(BigInt(kept!.amount_minor!)).toBe(123_450n);
    expect(await outcomes(later(MORNING, 5 * MIN))).toEqual(['sent']);
    expect(await outcomes(later(MORNING, 60 * MIN))).toEqual([]);
    expect(port.sent).toHaveLength(1);
  });

  it('`send` by day asks neither: its sender has', async () => {
    const [gone, off] = [await member(), await member()];
    await identity.setUserStatus(gone, 'closed');
    await listed(off);
    for (const p of [gone, off]) expect(await gate.send(p, REQUEST, newKey(), DAY)).toEqual({ action: 'sent' });
  });
});

describe("the zone in force is the one of the phone's country (T-2010)", () => {
  const US = () => `+1212555${String(1_000 + ++phones)}`;
  const memberOf = (code: '+1' | '+972') => member(code === '+1' ? { phone: US() } : {});
  const at = (iso: string) => new Date(iso);
  const counted = () => {
    const reads: string[] = [];
    gate = newGate({ identity: { listDevices: (id) => identity.listDevices(id), findUser: (id) => (reads.push(id), identity.findUser(id)) } });
    return reads;
  };

  it.each([
    ['+1', '2026-11-03T22:00:00Z', '2026-11-04T04:30:00Z', '2026-11-04T12:00:00Z'],
    ['+972', '2026-11-03T15:00:00Z', '2026-11-03T21:30:00Z', '2026-11-04T05:00:00Z'],
  ] as const)('a payment to a %s member at 17:00 there goes at once, and one at 23:30 is stored until 07:00 there', async (code, day, night, morning) => {
    const p = await memberOf(code);
    expect(await gate.send(p, text(), newKey(), at(day))).toEqual({ action: 'sent' });
    expect(await gate.send(p, text(), newKey(), at(night))).toEqual({ action: 'queued', releaseAt: at(morning).toISOString() });
    expect(await outcomes(later(at(morning), -1))).toEqual([]);
    expect(await outcomes(at(morning))).toEqual(['sent']);
    expect(port.sent).toHaveLength(2);
  });

  it.each([
    ['+1', '2026-11-01T03:30:00Z', '2026-11-01T12:00:00Z'],
    ['+1', '2027-03-14T04:30:00Z', '2027-03-14T11:00:00Z'],
    ['+972', '2026-10-24T20:30:00Z', '2026-10-25T05:00:00Z'],
    ['+972', '2027-03-25T21:30:00Z', '2027-03-26T04:00:00Z'],
  ] as const)('the night of a %s member that starts %s and has the clock changed ends at 07:00 there', async (code, night, morning) => {
    const p = await memberOf(code);
    expect(await gate.send(p, text(), newKey(), at(night))).toEqual({ action: 'queued', releaseAt: at(morning).toISOString() });
    expect(await outcomes(at(morning))).toEqual(['sent']);
  });

  it("a stored text whose release falls in the member's night under the zone in force is moved once, then sent once", async () => {
    const p = await member();
    expect(await gate.send(p, text(), 'k-moved', NIGHT)).toEqual({ action: 'queued', releaseAt: MORNING.toISOString() });
    const phone = US();
    await setPhone(p, phone);
    expect(await outcomes(MORNING)).toEqual(['moved']);
    const until = at('2026-11-02T12:00:00Z');
    expect(await rows()).toMatchObject([{ state: 'queued', attempts: 0, release_at: until }]);
    expect(await outcomes(later(until, -1))).toEqual([]);
    expect(await outcomes(until)).toEqual(['sent']);
    expect(await outcomes(later(until, 24 * 60 * MIN))).toEqual([]);
    expect(port.sent.map((n) => [n.key, n.to])).toEqual([['k-moved', phone]]);
  });

  it('a text whose member picks a zone with its night at every release is moved for 48 hours at most, then dropped unsent', async () => {
    const p = await member();
    await gate.send(p, text(), newKey(), NIGHT);
    const seen: string[] = [];
    let due = MORNING;
    while (seen.at(-1) !== 'dropped' && seen.length < 20) {
      const hour = due.getUTCHours();
      await prefs.set(p, { timeZone: hour <= 12 ? `Etc/GMT+${hour}` : `Etc/GMT-${24 - hour}` }, due); // midnight there
      seen.push(...(await outcomes(due)));
      due = (await rows())[0]!.release_at;
    }
    expect(seen).toEqual([...Array.from({ length: 7 }, () => 'moved'), 'dropped']);
    expect((await rows())[0]!.done_at).toEqual(later(MORNING, 49 * 60 * MIN));
    expect(port.asked).toEqual([]);
  });

  it('a push and a security message at 03:00 there go at once, and their zone is not asked for', async () => {
    const p = await member({ phone: US(), devices: 1 });
    const reads = counted();
    const three = at('2026-11-04T08:00:00Z');
    expect(await gate.send(p, text({ channel: 'push' }), newKey(), three)).toEqual({ action: 'sent' });
    expect(reads).toEqual([]);
    expect(await gate.send(p, { channel: 'sms', category: 'security', template: 'a.b', data: {} }, newKey(), three)).toEqual({ action: 'sent' });
    expect(reads).toEqual([p]); // for the number
    expect(await rows()).toEqual([]);
  });

  it('a send, a store and a release each read the account once, for the zone and the number', async () => {
    const p = await member({ phone: US() });
    const reads = counted();
    expect(await gate.send(p, text(), newKey(), at('2026-11-03T22:00:00Z'))).toEqual({ action: 'sent' });
    expect(reads).toHaveLength(1);
    expect(await gate.send(p, text(), newKey(), at('2026-11-04T04:30:00Z'))).toMatchObject({ action: 'queued' });
    expect(reads).toHaveLength(2);
    expect(await outcomes(at('2026-11-04T12:00:00Z'))).toEqual(['sent']);
    expect(reads).toHaveLength(3);
  });

  it('a text whose preferences cannot be read when it is sent is kept unsent, and the release keeps to them', async () => {
    const p = await member();
    await prefs.set(p, { optOut: ['money'] }, DAY);
    const unread = newGate({ db: { transaction: db.transaction, query: (t, v) => (t.includes('from notify.preference') ? Promise.reject(new Error('down')) : db.query(t, v)) } });
    expect(await unread.send(p, text(), newKey(), DAY)).toEqual({ action: 'queued', releaseAt: later(DAY, 5 * MIN).toISOString() });
    await expect(unread.send(p, text({ channel: 'push' }), newKey(), DAY)).rejects.toThrow('down');
    expect(await outcomes(later(DAY, 5 * MIN))).toEqual(['dropped']);
    expect(port.asked).toEqual([]);
  });

  it('a text whose account cannot be read when it is sent is kept unsent, and goes by a release at the hour of the member', async () => {
    const p = await member({ phone: US() });
    gate = newGate({ identity: { listDevices: (id) => identity.listDevices(id), findUser: () => Promise.reject(new Error('down')) } });
    const night = at('2026-11-04T04:30:00Z');
    expect(await gate.send(p, text(), newKey(), night)).toEqual({ action: 'queued', releaseAt: later(night, 5 * MIN).toISOString() });
    expect(await outcomes(later(night, 5 * MIN))).toEqual(['failed']);
    expect(port.asked).toEqual([]);
    gate = newGate();
    expect(await outcomes(later(night, 15 * MIN))).toEqual(['moved']);
    expect(port.asked).toEqual([]);
    expect(await outcomes(at('2026-11-04T12:00:00Z'))).toEqual(['sent']);
  });
});

describe('a release tells each outcome as it happens (T-2153, TST-NOT-001)', () => {
  const queue = async (n: GateNotice = text(), partyId?: string) => {
    const p = partyId ?? (await member());
    expect(await gate.send(p, n, newKey(), NIGHT)).toMatchObject({ action: 'queued' });
    return p;
  };
  /** Three notices due at once, `t.0` first. */
  const three = async () => {
    for (let i = 0; i < 3; i += 1) await queue(text({ template: `t.${i}` }));
    await db.query(`update notify.queued_notice set release_at = release_at - (3 - substr(template, 3)::int) * interval '1 minute'`);
  };
  /** A gate that records each claim in `seen`; the claim numbered `failsAt` fails. */
  const watched = (seen: string[], failsAt = 0) => {
    let claims = 0;
    return newGate({
      db: {
        transaction: db.transaction,
        query: (t, v) => {
          if (!t.includes('skip locked')) return db.query(t, v);
          seen.push('claim');
          return (claims += 1) === failsAt ? Promise.reject(new Error('down')) : db.query(t, v);
        },
      },
    });
  };

  it('calls back once for each notice, in order, before the next is taken', async () => {
    await three();
    const seen: string[] = [];
    const told: Released[] = [];
    const out = await watched(seen).release(MORNING, 10, (r) => {
      seen.push(r.template);
      told.push(r);
    });
    expect(seen).toEqual(['claim', 't.0', 'claim', 't.1', 'claim', 't.2', 'claim']);
    expect(told).toEqual(out);
  });

  it('a callback that throws does not stop the run', async () => {
    await three();
    const told: string[] = [];
    const out = await gate.release(MORNING, 10, (r) => {
      told.push(r.template);
      throw new Error('sink');
    });
    expect(out.map((r) => r.outcome)).toEqual(['sent', 'sent', 'sent']);
    expect(told).toEqual(['t.0', 't.1', 't.2']);
  });

  it('a run that stops part way has told what it took', async () => {
    await three();
    const told: string[] = [];
    await expect(watched([], 2).release(MORNING, 10, (r) => told.push(r.template))).rejects.toThrow('down');
    expect(told).toEqual(['t.0']);
  });

  it.each([
    ['refused for good by the provider', { status: 'failed', failureCode: 'INVALID_RECIPIENT' }],
    ['refused as a template the provider does not have', new NotifyError('VALIDATION_FAILED', 'no such template')],
  ] as const)('marks a notice %s as undelivered', async (_what, answer) => {
    await queue();
    port.answer = () => answer;
    expect(await gate.release(MORNING, 10)).toMatchObject([{ outcome: 'dropped', undelivered: true }]);
  });

  it('marks a notice dropped after its last try, or past its time, as undelivered; a try that leaves it queued is `failed`', async () => {
    await queue();
    port.answer = () => new NotifyError('PROVIDER_UNAVAILABLE', 'down');
    const [first] = await gate.release(MORNING, 10);
    expect(first).toMatchObject({ outcome: 'failed' });
    expect(first).not.toHaveProperty('undelivered');
    await db.query('update notify.queued_notice set attempts = $1', [MAX_TRIES - 1]);
    expect(await gate.release(later(MORNING, 5 * MIN), 10)).toMatchObject([{ outcome: 'dropped', undelivered: true }]);
    await queue();
    expect(await gate.release(later(MORNING, 48 * 60 * MIN), 10)).toMatchObject([{ outcome: 'dropped', undelivered: true }]);
  });

  it.each([
    ['for an opt-out', true, []],
    ['as undelivered', false, [true]],
  ] as const)('only the claim that ends a notice marks it: a later claim ends it %s while the first is still asking', async (_what, optsOut, marks) => {
    const p = await queue();
    const second: Released[] = [];
    let asked = 0;
    port.answer = async () => {
      // The first send outlasts its wait: a second worker claims the notice and ends it before the first has its refusal.
      if ((asked += 1) === 1) {
        if (optsOut) await prefs.set(p, { optOut: ['money'] }, MORNING);
        second.push(...(await newGate().release(later(MORNING, 5 * MIN), 1)));
      }
      return { status: 'failed', failureCode: 'INVALID_RECIPIENT' };
    };
    const first = await gate.release(MORNING, 1);
    expect([...second, ...first].map((r) => r.outcome)).toEqual(['dropped', 'dropped']);
    expect(first[0]).not.toHaveProperty('undelivered');
    expect(second.flatMap((r) => (r.undelivered ? [r.undelivered] : []))).toEqual(marks);
  });

  it('does not mark a notice that ends because the member turned it off', async () => {
    const [byPreference, byList, byClosing] = [await queue(), await queue(text({ template: REQUEST_RECEIVED_TEMPLATE })), await queue()];
    await prefs.set(byPreference, { optOut: ['money'] }, THREE);
    await optOuts.record(await phoneOf(byList), SYSTEM_ACTOR, THREE);
    await identity.setUserStatus(byClosing, 'closed');
    const ended = await gate.release(MORNING, 10);
    await queue();
    port.answer = () => ({ status: 'failed', failureCode: 'UNSUBSCRIBED' });
    ended.push(...(await gate.release(MORNING, 10)));
    expect(ended.map((r) => r.outcome)).toEqual(['dropped', 'dropped', 'dropped', 'dropped']);
    for (const r of ended) expect(r).not.toHaveProperty('undelivered');
  });
});

describe('an email to a member (T-2097)', () => {
  let details: FundingDetailsService;
  const email = (o: Partial<GateNotice> = {}) => text({ channel: 'email', template: 'a.mail', ...o });
  const setEmail = (partyId: string, address: string) => details.set(partyId, { firstName: 'Dana', lastName: 'Levi', email: address }, DAY);
  async function mailed(o: { devices?: number } = {}): Promise<{ partyId: string; address: string }> {
    const partyId = await member(o);
    const address = `m${phones}@example.test`;
    await setEmail(partyId, address);
    return { partyId, address };
  }
  const queue = async (partyId: string, key = newKey()) => {
    expect(await gate.send(partyId, email(), key, NIGHT)).toMatchObject({ action: 'queued' });
    return key;
  };
  /** Everything due from here on, for longer than any wait and any time to give up. */
  const drain = async (from: Date) => {
    const seen: Released[] = [];
    for (let h = 0; h <= 72; h += 1) seen.push(...(await gate.release(later(from, h * 60 * MIN), 50)));
    return seen.map(({ outcome, undelivered }) => ({ outcome, ...(undelivered ? { undelivered } : {}) }));
  };
  const LOST = { outcome: 'dropped', undelivered: true };
  const lost = (n: Notification) => new NotifyError('PROVIDER_UNAVAILABLE', `lost ${n.to}`);
  const refused = (n: Notification) => new NotifyError('PROVIDER_UNAVAILABLE', `busy ${n.to}`, { notTaken: true });

  beforeAll(() => {
    details = new FundingDetailsService({ db, pii, identity, audit: new AuditService(db) });
  });
  beforeEach(() => {
    gate = newGate({ emails: details });
  });

  it('by day it goes to the opened address, in the language and with the amount of a text, once for its key', async () => {
    const { partyId, address } = await mailed();
    await prefs.set(partyId, { language: 'he' }, DAY);
    expect(await gate.send(partyId, email(), 'mail-day', DAY)).toEqual({ action: 'sent' });
    expect(await gate.send(partyId, email(), 'mail-day', DAY)).toEqual({ action: 'sent' });
    expect(port.sent).toMatchObject([{ channel: 'email', to: address, locale: 'he', data: { amount: '\u20671,234.50\u00a0$\u2069' }, key: 'mail-day' }]);
    expect(port.asked).toHaveLength(1);
  });

  it('at night it waits, and goes to the address of the moment it is sent', async () => {
    const { partyId } = await mailed();
    await queue(partyId);
    expect(port.asked).toEqual([]);
    expect(await rows()).toMatchObject([{ state: 'queued', asked_at: null }]);
    await setEmail(partyId, 'new@example.test');
    expect(await outcomes(MORNING)).toEqual(['sent']);
    expect(port.sent.map((n) => n.to)).toEqual(['new@example.test']);
  });

  it('opted out, email not allowed, closed, erased, no row, an invitation email and a gate with no `emails` send nothing', async () => {
    const [off, noMail, closed, erased, invited] = [await mailed(), await mailed(), await mailed(), await mailed(), await mailed()].map((m) => m.partyId) as [string, string, string, string, string];
    const none = await member();
    const all = [off, noMail, closed, erased, invited, none];
    for (const p of all) await queue(p);
    await prefs.set(off, { optOut: ['money'] }, DAY);
    await prefs.set(noMail, { channels: { money: ['push', 'sms'] } }, DAY);
    for (const p of [closed, erased]) await identity.setUserStatus(p, 'closed');
    await db.query('select identity.erase_closed_party($1::uuid, $2::bytea, $3::bytea)', [erased, randomBytes(32), pii.seal('', 'identity.user_account.phone')]);
    await details.set(invited, { inviteEmail: 'parent@example.test' }, DAY);
    expect(await drain(MORNING)).toEqual(all.map(() => ({ outcome: 'dropped' })));
    // By day, too: a closed member's address is not used, unlike a phone.
    expect(await gate.send(off, email(), newKey(), DAY)).toEqual({ action: 'suppressed', reason: 'opted_out' });
    expect(await gate.send(noMail, email(), newKey(), DAY)).toEqual({ action: 'suppressed', reason: 'channel_not_allowed' });
    for (const p of [closed, erased, invited, none]) expect(await gate.send(p, email(), newKey(), DAY)).toEqual({ action: 'dropped' });
    expect(await newGate().send((await mailed()).partyId, email(), newKey(), DAY)).toEqual({ action: 'dropped' });
    expect(port.asked).toEqual([]);
  });

  it.each(['night', 'day'])('an answer that the mail was not taken is tried again, and one mail goes (%s)', async (when) => {
    const { partyId, address } = await mailed();
    port.answer = refused;
    let first = MORNING;
    if (when === 'night') {
      await queue(partyId);
      expect(await outcomes(MORNING)).toEqual(['failed']);
    } else {
      first = DAY;
      expect(await gate.send(partyId, email(), newKey(), DAY)).toMatchObject({ action: 'queued' });
    }
    expect(await rows()).toMatchObject([{ state: 'queued', attempts: 1, asked_at: null }]);
    port.answer = () => ({ status: 'failed', failureCode: 'RATE_LIMITED' });
    expect(await outcomes(later(first, 5 * MIN))).toEqual(['failed']);
    expect(await rows()).toMatchObject([{ state: 'queued', attempts: 2, asked_at: null }]);
    port.answer = () => ({ status: 'sent' });
    expect(await drain(later(first, 15 * MIN))).toEqual([{ outcome: 'sent' }]);
    expect(port.sent.map((n) => n.to)).toEqual([address]);
  });

  it('a mail that is never taken ends after its 8 tries', async () => {
    await queue((await mailed()).partyId);
    port.answer = refused;
    expect(await drain(MORNING)).toEqual([...Array.from({ length: MAX_TRIES - 1 }, () => ({ outcome: 'failed' })), LOST]);
    expect(port.asked).toHaveLength(MAX_TRIES);
  });

  it.each([
    ['a lost connection', lost],
    ['an error that is not the port\'s', (n: Notification) => new Error(`boom ${n.to}`)],
  ] as const)('%s ends the mail undelivered, with one request, whatever is released later', async (_what, answer) => {
    await queue((await mailed()).partyId);
    port.answer = answer;
    expect(await drain(MORNING)).toEqual([LOST]);
    expect(await rows()).toMatchObject([{ state: 'dropped', data: {}, amount_minor: null }]);
    expect(port.asked).toHaveLength(1);
  });

  it('by day such a mail is never asked for again, and the next release ends it, where it is counted', async () => {
    const { partyId } = await mailed();
    port.answer = lost;
    expect(await gate.send(partyId, email(), 'mail-lost', DAY)).toEqual({ action: 'queued', releaseAt: later(DAY, 5 * MIN).toISOString() });
    expect(await rows()).toMatchObject([{ state: 'queued', asked_at: DAY }]);
    port.answer = () => ({ status: 'sent' });
    expect(await drain(DAY)).toEqual([LOST]);
    expect(await gate.send(partyId, email(), 'mail-lost', later(DAY, 60 * MIN))).toEqual({ action: 'dropped' });
    expect(port.asked).toEqual(['mail-lost']);
  });

  it('a mail that was taken but whose outcome could not be written is not asked for again', async () => {
    await queue((await mailed()).partyId);
    const stopped = newGate({ emails: details, db: { transaction: db.transaction, query: (t, v) => (/set state/.test(t) ? Promise.reject(new Error('stopped')) : db.query(t, v)) } });
    expect((await stopped.release(MORNING, 10)).map((r) => r.outcome)).toEqual(['failed']);
    expect(await drain(MORNING)).toEqual([LOST]);
    expect(port.sent).toHaveLength(1);
  });

  it.each(['the preferences', 'the account', 'the address', 'the mark'])('%s that cannot be read or written before the request leaves the mail queued and not asked for; it goes later, once', async (what) => {
    const { partyId } = await mailed();
    await queue(partyId);
    const down = () => Promise.reject(new Error('down'));
    const sql = { 'the preferences': /notify\.preference/, 'the mark': /set asked_at/ }[what];
    const part = newGate({
      emails: what === 'the address' ? { emailOf: down } : details,
      ...(what === 'the account' ? { identity: { listDevices: (id) => identity.listDevices(id), findUser: down } } : {}),
      ...(sql ? { db: { transaction: db.transaction, query: (t, v) => (sql.test(t) ? down() : db.query(t, v)) } } : {}),
    });
    expect((await part.release(MORNING, 10)).map((r) => r.outcome)).toEqual(['failed']);
    expect(port.asked).toEqual([]);
    expect(await rows()).toMatchObject([{ state: 'queued', asked_at: null }]);
    expect(await drain(MORNING)).toEqual([{ outcome: 'sent' }]);
    expect(port.asked).toHaveLength(1);
  });

  it('the mark is committed before the request, and only the claim that holds the row writes it', async () => {
    const { partyId } = await mailed();
    await queue(partyId);
    const marks: unknown[] = [];
    port.answer = async () => (marks.push((await rows())[0]!.asked_at), { status: 'sent' });
    // The first claim is slow to find the address: meanwhile its wait ends and another claim sends.
    const slow = newGate({ emails: { emailOf: async (id) => (await gate.release(later(MORNING, 5 * MIN), 10), details.emailOf(id)) } });
    expect((await slow.release(MORNING, 1)).map((r) => r.outcome)).toEqual(['sent']);
    expect(marks).toEqual([later(MORNING, 5 * MIN)]);
    expect(port.asked).toHaveLength(1);
  });

  it('the same steps by SMS are as before: an unknown outcome is asked for again, and nothing is marked', async () => {
    const { partyId } = await mailed();
    port.answer = lost;
    await gate.send(partyId, text(), 'sms-lost', DAY);
    expect(await rows()).toMatchObject([{ state: 'queued', asked_at: null }]);
    port.answer = refused;
    expect(await outcomes(later(DAY, 5 * MIN))).toEqual(['failed']);
    port.answer = () => ({ status: 'sent' });
    expect(await drain(DAY)).toEqual([{ outcome: 'sent' }]);
    expect(port.asked).toEqual(['sms-lost', 'sms-lost', 'sms-lost']);
    expect(await rows()).toMatchObject([{ state: 'sent', asked_at: null }]);
  });

  it('no row, answer or console line holds the address', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const said: unknown[] = [];
    for (const answer of [() => ({ status: 'sent' as const }), lost, refused]) {
      const [night, day] = [await mailed(), await mailed()];
      port.answer = answer;
      await queue(night.partyId);
      said.push(await rows(), await gate.release(MORNING, 10), await gate.send(day.partyId, email(), newKey(), DAY), await rows());
    }
    said.push(await gate.send((await mailed()).partyId, email({ category: 'security' }), newKey(), DAY).catch(String));
    said.push(...spies.map((s) => s.mock.calls));
    for (const s of spies) s.mockRestore();
    expect(port.asked).toHaveLength(7);
    expect(JSON.stringify(said)).not.toContain('example.test');
  });
});
