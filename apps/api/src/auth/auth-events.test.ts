// T-1127 (REQ-AUTH-008): the durable auth-event outbox and its consumer. A `new_device_sign_in` emitted by the passkey and the social
// sign-in reaches the member's other devices exactly once; an event written by one API instance is delivered by another (a restart
// between emit and delivery loses nothing); a provider outage delivers after a retry, once. The SSO half is in staff-sso.test.ts.
import { createHash, randomBytes } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { NotifyError, SIM_OTP_CODE, SimPasskeyDevice, type Delivery, type Notification, type NotifyPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../app.ts';
import { StaticFlags, type FeatureFlags } from '../billing/capabilities.ts';
import { sha256Url } from '../crypto/hash.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { socialBrowser, SOCIAL_TEST } from '../test-social.ts';
import { AUTH_EVENT_MAX_ATTEMPTS, AUTH_EVENT_WINDOW_MS, AuthEventDelivery, MemoryAuthEvents, authEventBackoffMs, type AuthEvent } from './auth-events.ts';
import { PostgresIdentityRepository } from './pg-repository.ts';
import { recordSignIn } from './passkeys.ts';
import { generateSigningKey } from './tokens.ts';

let db: TestDatabase;
let host: SimulatorHost;
let app: App;
const NOW = new Date('2026-12-07T09:00:00Z');
const ISSUER = 'https://api.zuz.example';
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const base = new StaticFlags();
const flags: FeatureFlags = { isOn: (k) => (k === 'auth.social.enabled' ? true : base.isOn(k)), keys: () => base.keys() };
let key: Awaited<ReturnType<typeof generateSigningKey>>;
/** One API instance: its own identity repository object over the shared database, as a restarted task would have. */
const boot = (): App => createApp({ db, registry: host.registry, market: 'IL', signingKey: key, issuer: ISSUER, clock: () => NOW, flags, pii, identity: new PostgresIdentityRepository(db, pii), social: SOCIAL_TEST });

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  key = await generateSigningKey();
  app = boot();
}, 60_000);
afterAll(async () => db.close());

/** A member with a first device `phone-{tag}` holding a push token; returns the party and the passkey to sign in with. */
async function member(tag: string, phone: string) {
  const s = app.services;
  const started = await s.otp.start({ phone, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `phone-${tag}`, deviceName: 'Phone' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: `phone-${tag}`, deviceName: 'Phone', response: await device.register(r1.options!) });
  const partyId = (await s.tokens.verifyAccess(r2.tokens!.accessToken)).partyId;
  await s.identity.upsertDevice({ partyId, deviceId: `phone-${tag}`, firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: `ExponentPushToken[${tag}]` });
  return { partyId, device, token: `ExponentPushToken[${tag}]` };
}
async function passkeySignIn(a: App, device: SimPasskeyDevice, deviceId: string) {
  const o = await a.services.passkeys.authenticate({ deviceId });
  return a.services.passkeys.authenticate({ deviceId, response: await device.authenticate(o.options!) });
}
const alertsTo = (token: string) => host.simulators.notify.sent.filter((m) => m.to === token);
const deliveries = async (partyId: string) =>
  (await db.query<{ recipients: number }>('select d.recipients from ops.auth_event_delivery d join ops.auth_event e on e.id = d.event_id where e.party_id = $1', [partyId])).rows;

describe('T-1127 the auth-event outbox: each sign-in method delivers once', () => {
  it('passkey: a new device writes one event, the consumer pushes the security alert to the OTHER device once, and nothing more on a re-run or a repeat sign-in', async () => {
    const m = await member('pk1', '+972501127001');
    await passkeySignIn(app, m.device, 'tablet-pk1');
    expect(await app.services.authEvents.list(m.partyId)).toEqual([{ type: 'new_device_sign_in', partyId: m.partyId, deviceId: 'tablet-pk1', at: NOW.toISOString() }]);
    expect(alertsTo(m.token)).toHaveLength(0); // nothing is sent at sign-in time; the worker sends
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token).map((n) => [n.template, n.category, n.channel, n.data])).toEqual([['security.new_device_sign_in', 'security', 'push', { at: NOW.toISOString() }]]);
    await app.services.authEventDelivery.run();
    await passkeySignIn(app, m.device, 'tablet-pk1');
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token)).toHaveLength(1);
    expect(await app.services.authEvents.list(m.partyId)).toHaveLength(1);
    expect(await deliveries(m.partyId)).toEqual([{ recipients: 1 }]);
  });

  it('social: a linked member signing in with Apple on a new device is alerted once, through the same outbox', async () => {
    const m = await member('so1', '+972501127002');
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('member', $1, 'apple', 'apple:t1127so1')`, [m.partyId]);
    const res = await socialBrowser(app).signIn('apple', 't1127so1', 'mac-so1');
    expect(res.status).toBe(200);
    const events = await app.services.authEvents.list(m.partyId);
    expect(events).toEqual([{ type: 'new_device_sign_in', partyId: m.partyId, deviceId: 'mac-so1', at: NOW.toISOString() }]);
    await app.services.authEventDelivery.run();
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token).map((n) => n.template)).toEqual(['security.new_device_sign_in']);
  });

  it('a restart between emit and delivery loses nothing: an event written by one instance is delivered once by another', async () => {
    const m = await member('rs1', '+972501127003');
    const before = boot();
    await passkeySignIn(before, m.device, 'laptop-rs1');
    const after = boot(); // the first instance is gone; only the database carries over
    expect((await after.services.authEventDelivery.run()).delivered).toBeGreaterThanOrEqual(1);
    await before.services.authEventDelivery.run();
    expect(alertsTo(m.token)).toHaveLength(1);
  });

  it('a provider outage leaves the event undelivered; the next run delivers it once', async () => {
    const m = await member('rt1', '+972501127004');
    await passkeySignIn(app, m.device, 'watch-rt1');
    let down = true;
    const sim = host.simulators.notify;
    const flaky: NotifyPort = {
      send: (n: Notification, k: string): Promise<Delivery> => (down ? Promise.reject(new NotifyError('PROVIDER_UNAVAILABLE', 'down')) : sim.send(n, k)),
      getDelivery: (id) => sim.getDelivery(id),
    };
    let now = NOW;
    const consumer = new AuthEventDelivery({ db, identity: app.services.identity, notify: () => flaky, clock: { now: () => now }, metrics: { put: () => undefined } });
    expect(await consumer.run()).toMatchObject({ delivered: 0, failed: 1, gaveUp: 0, errorClasses: ['NotifyError'] });
    expect(await deliveries(m.partyId)).toEqual([]);
    down = false;
    expect((await consumer.run()).delivered).toBe(0); // not due yet: the first retry waits a minute
    now = new Date(NOW.getTime() + authEventBackoffMs(1));
    expect((await consumer.run()).delivered).toBe(1);
    await consumer.run();
    expect(alertsTo(m.token)).toHaveLength(1);
  });

  it('a member with no other reachable device: the event is recorded as delivered to 0 recipients, never sent to the signing device itself', async () => {
    const m = await member('nd1', '+972501127005');
    // phone-nd1's token is one the provider refuses for good (skipped, not retried), and the new device, which has a token, is not told about itself.
    await app.services.identity.upsertDevice({ partyId: m.partyId, deviceId: 'phone-nd1', firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: 'not-a-push-token' });
    await passkeySignIn(app, m.device, 'tab-nd1');
    await app.services.identity.upsertDevice({ partyId: m.partyId, deviceId: 'tab-nd1', firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: 'ExponentPushToken[tab-nd1]' });
    await app.services.authEventDelivery.run();
    expect(alertsTo('ExponentPushToken[tab-nd1]')).toHaveLength(0);
    expect(await deliveries(m.partyId)).toEqual([{ recipients: 0 }]);
  });

  it('the event row holds the type, party, device and time only (no IdP claim), and an event older than the window is not sent', async () => {
    const cols = (await db.query<{ column_name: string }>("select column_name from information_schema.columns where table_schema = 'ops' and table_name = 'auth_event' order by ordinal_position")).rows.map((r) => r.column_name);
    expect(cols).toEqual(['id', 'key', 'type', 'party_id', 'device_id', 'occurred_at', 'created_at']);
    const m = await member('ol1', '+972501127006');
    await app.services.authEvents.emit({ type: 'new_device_sign_in', partyId: m.partyId, deviceId: 'old-ol1', at: new Date(NOW.getTime() - AUTH_EVENT_WINDOW_MS - 1).toISOString() });
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token)).toHaveLength(0);
  });
});

describe('T-1127 recordSignIn: the event before the device row', () => {
  const repo = () => {
    const devices = new Map<string, boolean>();
    let failDevice = false;
    return {
      fail: (v: boolean) => (failDevice = v),
      listDevices: async (p: string) => [...devices.keys()].filter((k) => k.startsWith(`${p}|`)).map((k) => ({ partyId: p, deviceId: k.split('|')[1]!, firstSeenAt: '', lastSeenAt: '' })),
      upsertDevice: async (d: { partyId: string; deviceId: string }) => {
        if (failDevice) throw new Error('device store down');
        const isNew = !devices.has(`${d.partyId}|${d.deviceId}`);
        devices.set(`${d.partyId}|${d.deviceId}`, true);
        return { isNew };
      },
    };
  };

  it('a device write that fails after the emit keeps the event, and the retry adds no second one', async () => {
    const r = repo();
    const sink = new MemoryAuthEvents();
    r.fail(true);
    await expect(recordSignIn(r, sink, 'p1', 'd1', NOW.toISOString())).rejects.toThrow('device store down');
    r.fail(false);
    await recordSignIn(r, sink, 'p1', 'd1', NOW.toISOString());
    await recordSignIn(r, sink, 'p1', 'd1', NOW.toISOString());
    expect(sink.items).toHaveLength(1);
  });

  it('an emit that fails writes no device row, so the retry emits again', async () => {
    const r = repo();
    const items: string[] = [];
    let down = true;
    const sink = { emit: async (e: { deviceId: string }) => { if (down) { down = false; throw new Error('outbox down'); } items.push(e.deviceId); } };
    await expect(recordSignIn(r, sink, 'p2', 'd2', NOW.toISOString())).rejects.toThrow('outbox down');
    expect(await r.listDevices('p2')).toEqual([]);
    await recordSignIn(r, sink, 'p2', 'd2', NOW.toISOString());
    expect(items).toEqual(['d2']);
  });
});

// The review of #573: backoff, give-up and expiry, so events that keep failing never hold back a newer alert.
describe('T-1127 retries: backoff, give-up and expiry', () => {
  let now = new Date('2026-12-08T09:00:00Z');
  const puts: number[] = [];
  const sim = () => host.simulators.notify;
  /** A consumer whose push provider is unreachable for the tokens containing `dead` and fine for the rest. */
  const consumer = (dead: string) => {
    const halfDown: NotifyPort = {
      send: (n: Notification, k: string): Promise<Delivery> => (n.to.includes(dead) ? Promise.reject(new NotifyError('PROVIDER_UNAVAILABLE', 'down')) : sim().send(n, k)),
      getDelivery: (id) => sim().getDelivery(id),
    };
    return new AuthEventDelivery({ db, identity: app.services.identity, notify: () => halfDown, clock: { now: () => now }, metrics: { put: (v) => void puts.push(v['auth.alert_undelivered'] ?? 0) } });
  };
  /** A party whose other device has `token`, with one new-device event at `at`. */
  async function eventFor(tag: string, token: string, at: Date): Promise<string> {
    const partyId = crypto.randomUUID();
    await app.services.identity.upsertDevice({ partyId, deviceId: `old-${tag}`, firstSeenAt: at.toISOString(), lastSeenAt: at.toISOString(), pushToken: token });
    await app.services.authEvents.emit({ type: 'new_device_sign_in', partyId, deviceId: `new-${tag}`, at: at.toISOString() });
    return partyId;
  }
  const attempts = async (partyId: string) =>
    (await db.query<{ attempt: number; error_class: string; next_at: Date | string | null }>('select t.attempt, t.error_class, t.next_at from ops.auth_event_attempt t join ops.auth_event e on e.id = t.event_id where e.party_id = $1 order by t.attempt', [partyId])).rows.map((r) => ({ attempt: r.attempt, error_class: r.error_class, next_at: r.next_at === null ? null : new Date(r.next_at).toISOString() }));

  it('more failing events than the batch limit do not hold back a newer event: it is delivered once, without the clock moving', async () => {
    now = new Date('2026-12-08T09:00:00Z');
    const limit = 3;
    const dead: string[] = [];
    for (let i = 0; i < limit + 2; i += 1) dead.push(await eventFor(`sv${i}`, `ExponentPushToken[dead-sv${i}]`, new Date(now.getTime() - 60_000 + i)));
    const fresh = await eventFor('sv-ok', 'ExponentPushToken[sv-ok]', now);
    const c = consumer('[dead-sv');
    expect(await c.run(limit)).toMatchObject({ delivered: 0, failed: limit });
    expect(await c.run(limit)).toMatchObject({ delivered: 1, failed: 2 }); // the two failing ones left over, and the newer one
    expect(await c.run(limit)).toMatchObject({ delivered: 0, failed: 0 }); // nothing is due again inside the minute
    expect(alertsTo('ExponentPushToken[sv-ok]')).toHaveLength(1);
    expect(await deliveries(fresh)).toEqual([{ recipients: 1 }]);
    for (const p of dead) expect((await attempts(p)).map((a) => a.attempt)).toEqual([1]);
  });

  it('backs off 1, 2, 4 ... minutes up to an hour, gives up after the last try with a terminal row and one metric, and never tries again', async () => {
    now = new Date('2026-12-09T09:00:00Z');
    const start = now;
    const party = await eventFor('bo', 'ExponentPushToken[dead-bo]', now);
    const c = consumer('[dead-bo');
    puts.length = 0;
    let tries = 0;
    for (let n = 1; n <= AUTH_EVENT_MAX_ATTEMPTS; n += 1) {
      const r = await c.run();
      tries += r.failed;
      const last = (await attempts(party)).at(-1)!;
      expect(last.attempt).toBe(n);
      if (n < AUTH_EVENT_MAX_ATTEMPTS) {
        expect(last).toEqual({ attempt: n, error_class: 'NotifyError', next_at: new Date(now.getTime() + authEventBackoffMs(n)).toISOString() });
        // one millisecond before it is due, nothing happens
        now = new Date(now.getTime() + authEventBackoffMs(n) - 1);
        expect((await c.run()).failed).toBe(0);
        now = new Date(now.getTime() + 1);
      } else {
        expect(last).toEqual({ attempt: n, error_class: 'gave_up', next_at: null });
        expect(r.gaveUp).toBe(1);
      }
    }
    expect(tries).toBe(AUTH_EVENT_MAX_ATTEMPTS);
    expect([authEventBackoffMs(1), authEventBackoffMs(2), authEventBackoffMs(3), authEventBackoffMs(7), authEventBackoffMs(20)]).toEqual([60_000, 120_000, 240_000, 3_600_000, 3_600_000]);
    expect(puts).toEqual([1]);
    now = new Date(start.getTime() + 3 * 86_400_000);
    expect((await c.run()).failed).toBe(0);
    expect(await attempts(party)).toHaveLength(AUTH_EVENT_MAX_ATTEMPTS);
    expect(await deliveries(party)).toEqual([]);
  });

  it('an undelivered event that leaves the 7-day window gets a terminal expired row and one metric, once', async () => {
    now = new Date('2026-12-20T09:00:00Z');
    const party = await eventFor('ex', 'ExponentPushToken[ex-ok]', new Date(now.getTime() - AUTH_EVENT_WINDOW_MS - 60_000));
    const c = consumer('[dead-ex');
    puts.length = 0;
    expect(await c.run()).toMatchObject({ expired: 1, delivered: 0 });
    expect(await c.run()).toMatchObject({ expired: 0, delivered: 0 });
    expect(await attempts(party)).toEqual([{ attempt: 1, error_class: 'expired', next_at: null }]);
    expect(puts).toEqual([1]);
    expect(alertsTo('ExponentPushToken[ex-ok]')).toHaveLength(0);
  });

  it('a final failed result (UNSUBSCRIBED, INVALID_RECIPIENT) is that device\'s final answer: not counted, not retried, the other device still counted', async () => {
    now = new Date('2026-12-21T09:00:00Z');
    const partyId = await eventFor('fr', 'bounce@example.com', now); // not a push token: refused for good by the provider
    await app.services.identity.upsertDevice({ partyId, deviceId: 'other-fr', firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: 'ExponentPushToken[fr-ok]' });
    const unsub = crypto.randomUUID();
    await app.services.identity.upsertDevice({ partyId: unsub, deviceId: 'old-un', firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: 'ExponentPushToken[un]' });
    const failing: NotifyPort = { send: async (n, k) => (n.to === 'ExponentPushToken[un]' ? { messageId: `m-${k}`, channel: n.channel, status: 'failed', failureCode: 'UNSUBSCRIBED' } : sim().send(n, k)), getDelivery: (id) => sim().getDelivery(id) };
    await app.services.authEvents.emit({ type: 'new_device_sign_in', partyId: unsub, deviceId: 'new-un', at: now.toISOString() });
    const c = new AuthEventDelivery({ db, identity: app.services.identity, notify: () => failing, clock: { now: () => now }, metrics: { put: () => undefined } });
    expect(await c.run()).toMatchObject({ failed: 0 });
    expect(await deliveries(partyId)).toEqual([{ recipients: 1 }]);
    expect(await deliveries(unsub)).toEqual([{ recipients: 0 }]);
  });
});

describe('T-1127 a transient failed result (RATE_LIMITED, PROVIDER_UNAVAILABLE) is retried for that device only', () => {
  it('the rate-limited device is retried under a new key and alerted once later; the other device is alerted exactly once', async () => {
    let now = new Date('2026-12-22T09:00:00Z');
    const partyId = crypto.randomUUID();
    for (const [deviceId, token] of [['ok-tr', 'ExponentPushToken[tr-ok]'], ['rl-tr', 'ExponentPushToken[tr-rl]']] as const) {
      await app.services.identity.upsertDevice({ partyId, deviceId, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: token });
    }
    await app.services.authEvents.emit({ type: 'new_device_sign_in', partyId, deviceId: 'new-tr', at: now.toISOString() });
    // A provider idempotent by key, as the port contract says: a key answers its first result again. tr-rl is rate limited for its first two keys.
    const byKey = new Map<string, Delivery>();
    const real: string[] = [];
    let limited = 2;
    const port: NotifyPort = {
      send: async (n, k) => {
        const prior = byKey.get(k);
        if (prior) return prior;
        let d: Delivery;
        if (n.to === 'ExponentPushToken[tr-rl]' && limited > 0) {
          limited -= 1;
          d = { messageId: `m${byKey.size}`, channel: 'push', status: 'failed', failureCode: 'RATE_LIMITED' };
        } else {
          real.push(n.to);
          d = { messageId: `m${byKey.size}`, channel: 'push', status: 'sent' };
        }
        byKey.set(k, d);
        return d;
      },
      getDelivery: async () => { throw new NotifyError('UNKNOWN_MESSAGE', 'x'); },
    };
    const c = new AuthEventDelivery({ db, identity: app.services.identity, notify: () => port, clock: { now: () => now }, metrics: { put: () => undefined } });
    const tries = async () => (await db.query<{ error_class: string }>('select t.error_class from ops.auth_event_attempt t join ops.auth_event e on e.id = t.event_id where e.party_id = $1 order by t.attempt', [partyId])).rows.map((r) => r.error_class);
    expect(await c.run()).toMatchObject({ delivered: 0, failed: 1, errorClasses: ['TransientDeliveryError'] });
    expect(real).toEqual(['ExponentPushToken[tr-ok]']);
    expect(await tries()).toEqual(['TransientDeliveryError']);
    now = new Date(now.getTime() + authEventBackoffMs(1));
    expect(await c.run()).toMatchObject({ delivered: 0, failed: 1 }); // the retry key is rate limited too
    now = new Date(now.getTime() + authEventBackoffMs(2));
    expect(await c.run()).toMatchObject({ delivered: 1, failed: 0 });
    expect(real.sort()).toEqual(['ExponentPushToken[tr-ok]', 'ExponentPushToken[tr-rl]']);
    expect(await tries()).toEqual(['TransientDeliveryError', 'TransientDeliveryError']);
    expect(await deliveries(partyId)).toEqual([{ recipients: 2 }]);
    // three keys for the rate-limited device (base, r1, r2), one for the other
    expect([...byKey.keys()].filter((k) => /:r\d$/.test(k))).toHaveLength(2);
    expect(byKey.size).toBe(4);
  });
});

describe('T-1127 passkey_added is keyed on the credential id', () => {
  it('a retried emit of the same added passkey is one event and one alert; another passkey is another', async () => {
    const m = await member('pa1', '+972501127007');
    const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
    const added = (credentialId: string, ms: number): AuthEvent => ({ type: 'passkey_added', partyId: m.partyId, deviceId: 'pixel-pa1', at: at(ms), credentialId });
    await app.services.authEvents.emit(added('cred-pa1', 0));
    await app.services.authEvents.emit(added('cred-pa1', 5_000)); // the retry, a few seconds later
    expect((await app.services.authEvents.list(m.partyId)).filter((e) => e.type === 'passkey_added')).toEqual([added('cred-pa1', 0)]);
    await app.services.authEventDelivery.run();
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token).map((n) => n.template)).toEqual(['security.passkey_added']);
    await app.services.authEvents.emit(added('cred-pa2', -1_000));
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token).map((n) => n.template)).toEqual(['security.passkey_added', 'security.passkey_added']);
  });

  it('a registration whose passkey write fails after the emit leaves one event; the event names the credential', async () => {
    const m = await member('pa3', '+972501127008');
    const principal = await app.services.tokens.verifyAccess((await app.services.tokens.issue({ partyId: m.partyId, deviceId: 'phone-pa3', roles: ['member'] })).accessToken);
    const identity = app.services.identity;
    identity.addPasskey = async () => { throw new Error('passkey store down'); };
    const device = new SimPasskeyDevice();
    try {
      const step1 = await app.services.passkeys.register({ principal, deviceId: 'pixel-pa3', deviceName: 'Pixel' });
      await expect(app.services.passkeys.register({ principal, deviceId: 'pixel-pa3', deviceName: 'Pixel', response: await device.register(step1.options!) })).rejects.toThrow('passkey store down');
    } finally {
      // Removed, not reassigned: an own property bound to this object would be inherited by a transaction's repository (T-1917).
      Reflect.deleteProperty(identity, 'addPasskey');
    }
    const events = (await app.services.authEvents.list(m.partyId)).filter((e) => e.type === 'passkey_added');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ deviceId: 'pixel-pa3', credentialId: expect.any(String) });
  });
});

// T-1917: a changed sign-in method is told to every device.
describe('T-1917 sign_in_method_added and sign_in_method_removed', () => {
  const change = (type: 'sign_in_method_added' | 'sign_in_method_removed', partyId: string, changeId: string, deviceId: string): AuthEvent => ({ type, partyId, provider: 'apple', changeId, deviceId, at: NOW.toISOString() });

  it('each event reaches every device once, the one that made the change too; a replay adds nothing; the message holds no subject, address or party id', async () => {
    const m = await member('sm1', '+972501917001');
    await app.services.identity.upsertDevice({ partyId: m.partyId, deviceId: 'tablet-sm1', firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: 'ExponentPushToken[sm1-b]' });
    await app.services.authEvents.emit(change('sign_in_method_added', m.partyId, 'flow-1', 'tablet-sm1'));
    await app.services.authEvents.emit(change('sign_in_method_added', m.partyId, 'flow-1', 'tablet-sm1'));
    await app.services.authEvents.emit(change('sign_in_method_removed', m.partyId, 'removal-1', 'tablet-sm1'));
    expect((await app.services.authEvents.list(m.partyId)).map((e) => e.type).sort()).toEqual(['sign_in_method_added', 'sign_in_method_removed']);
    expect(await app.services.authEvents.list(m.partyId)).toContainEqual(change('sign_in_method_added', m.partyId, 'flow-1', 'tablet-sm1'));
    await app.services.authEventDelivery.run();
    await app.services.authEventDelivery.run();
    for (const token of [m.token, 'ExponentPushToken[sm1-b]']) {
      const got = alertsTo(token).map((n) => [n.template, n.category, n.channel, n.data]).sort();
      expect(got).toEqual([
        ['security.sign_in_method_added', 'security', 'push', { provider: 'apple', at: NOW.toISOString() }],
        ['security.sign_in_method_removed', 'security', 'push', { provider: 'apple', at: NOW.toISOString() }],
      ]);
      expect(JSON.stringify(alertsTo(token))).not.toContain(m.partyId);
    }
    // A later change of the same provider is its own event.
    await app.services.authEvents.emit(change('sign_in_method_added', m.partyId, 'flow-2', 'tablet-sm1'));
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token)).toHaveLength(3);
  });

  // An event asked for before the change must answer the same key after it, until it ends.
  it('an event of an older kind asked for before 2026-12-26 keeps the key of the event and the device only', async () => {
    const m = await member('sm3', '+972501917003');
    await app.services.authEvents.emit({ type: 'new_device_sign_in', partyId: m.partyId, deviceId: 'laptop-sm3', at: NOW.toISOString() });
    await app.services.authEvents.emit({ type: 'passkey_added', partyId: m.partyId, deviceId: 'laptop-sm3', at: NOW.toISOString(), credentialId: 'cred-sm3' });
    const keys: string[] = [];
    const port: NotifyPort = {
      send: async (n: Notification, k: string) => {
        if (n.to === m.token) keys.push(k);
        return host.simulators.notify.send(n, k);
      },
      getDelivery: (id) => host.simulators.notify.getDelivery(id),
    };
    await new AuthEventDelivery({ db, identity: app.services.identity, notify: () => port, clock: { now: () => NOW }, metrics: { put: () => undefined } }).run();
    const ids = (await db.query<{ id: string }>('select id from ops.auth_event where party_id = $1', [m.partyId])).rows.map((r) => r.id);
    const device = createHash('sha256').update('phone-sm3').digest('base64url').slice(0, 22);
    expect(keys.sort()).toEqual(ids.map((id) => `auth-event:${id}:${device}`).sort());
    expect(keys).toHaveLength(2);
  });

  it('the push key of these events names the token it goes to, as a hash', async () => {
    const m = await member('sm2', '+972501917002');
    await app.services.authEvents.emit(change('sign_in_method_removed', m.partyId, 'removal-2', 'phone-sm2'));
    const keys: string[] = [];
    const port: NotifyPort = {
      send: async (n: Notification, k: string) => {
        if (n.to === m.token) keys.push(k);
        return host.simulators.notify.send(n, k);
      },
      getDelivery: (id) => host.simulators.notify.getDelivery(id),
    };
    await new AuthEventDelivery({ db, identity: app.services.identity, notify: () => port, clock: { now: () => NOW }, metrics: { put: () => undefined } }).run();
    expect(keys).toEqual([expect.stringContaining(`:${sha256Url(m.token).slice(0, 16)}`)]);
    expect(keys[0]).not.toContain(m.token);
    expect(keys[0]!.length).toBeLessThanOrEqual(128);
  });
});

// T-2008: a removed passkey is told to every device.
describe('passkey_removed (T-2008, TST-AUTH-006)', () => {
  const removed = (partyId: string, changeId: string, deviceId: string): AuthEvent => ({ type: 'passkey_removed', partyId, changeId, deviceId, at: NOW.toISOString() });

  it('the event reaches every device once, the one that made the change too, and its message holds the time only', async () => {
    const m = await member('pr1', '+972502008001');
    const tablet = 'ExponentPushToken[pr1-b]';
    await app.services.identity.upsertDevice({ partyId: m.partyId, deviceId: 'tablet-pr1', firstSeenAt: NOW.toISOString(), lastSeenAt: NOW.toISOString(), pushToken: tablet });
    await app.services.authEvents.emit(removed(m.partyId, 'change-1', 'tablet-pr1'));
    await app.services.authEventDelivery.run();
    await app.services.authEventDelivery.run();
    for (const token of [m.token, tablet]) {
      expect(alertsTo(token).map((n) => [n.template, n.category, n.channel, n.data])).toEqual([['security.passkey_removed', 'security', 'push', { at: NOW.toISOString() }]]);
    }
    expect(await deliveries(m.partyId)).toEqual([{ recipients: 2 }]);
  });

  it('two removals are two events, and a replay of one adds nothing', async () => {
    const m = await member('pr2', '+972502008002');
    const [one, two] = [removed(m.partyId, 'change-1', 'phone-pr2'), removed(m.partyId, 'change-2', 'phone-pr2')];
    for (const e of [one, two, one]) await app.services.authEvents.emit(e);
    const kept = await app.services.authEvents.list(m.partyId);
    expect(kept).toHaveLength(2);
    expect(kept).toEqual(expect.arrayContaining([one, two]));
    expect((await db.query<{ key: string }>('select key from ops.auth_event where party_id = $1 order by key', [m.partyId])).rows.map((r) => r.key)).toEqual([`passkey_removed:${m.partyId}:change-1`, `passkey_removed:${m.partyId}:change-2`]);
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token)).toHaveLength(2);
  });

  it('its push key names the token it goes to, as a hash', async () => {
    const m = await member('pr3', '+972502008003');
    await app.services.authEvents.emit(removed(m.partyId, 'change-3', 'phone-pr3'));
    const keys: string[] = [];
    const port: NotifyPort = {
      send: async (n: Notification, k: string) => {
        if (n.to === m.token) keys.push(k);
        return host.simulators.notify.send(n, k);
      },
      getDelivery: (id) => host.simulators.notify.getDelivery(id),
    };
    await new AuthEventDelivery({ db, identity: app.services.identity, notify: () => port, clock: { now: () => NOW }, metrics: { put: () => undefined } }).run();
    const { id } = (await db.query<{ id: string }>('select id from ops.auth_event where party_id = $1', [m.partyId])).rows[0]!;
    expect(keys).toEqual([`auth-event:${id}:${sha256Url('phone-pr3').slice(0, 22)}:${sha256Url(m.token).slice(0, 16)}`]);
    expect(keys[0]!.length).toBeLessThanOrEqual(128);
  });
});

describe('an event of a kind this worker does not know (T-2008, TST-AUTH-006)', () => {
  it('stays undelivered and is counted, stops no event after it, takes no place in the limit, and goes out once from a worker that knows it', async () => {
    while ((await app.services.authEventDelivery.run()).delivered > 0);
    const m = await member('uk1', '+972502008004');
    const { rows } = await db.query<{ def: string }>(`select pg_get_constraintdef(oid) as def from pg_constraint where conname = 'auth_event_type_check'`);
    await db.query('alter table ops.auth_event drop constraint auth_event_type_check');
    try {
      const later = [crypto.randomUUID(), crypto.randomUUID()];
      for (const [i, id] of later.entries()) {
        await db.query('insert into ops.auth_event (id, key, type, party_id, device_id, occurred_at) values ($1, $2, $3, $4, $5, $6)', [id, `kind_of_a_later_release:${m.partyId}:change-${i}`, 'kind_of_a_later_release', m.partyId, 'phone-uk1', new Date(NOW.getTime() - 60_000 + i)]);
      }
      await app.services.authEvents.emit({ type: 'new_device_sign_in', partyId: m.partyId, deviceId: 'laptop-uk1', at: NOW.toISOString() });
      // Older than the event this worker knows, and as many as the limit.
      expect(await app.services.authEventDelivery.run(2)).toEqual({ delivered: 1, failed: 0, gaveUp: 0, expired: 0, unknown: 2, errorClasses: [] });
      expect(alertsTo(m.token).map((n) => n.template)).toEqual(['security.new_device_sign_in']);
      const touched = 'select event_id from ops.auth_event_delivery where event_id = any($1::uuid[]) union all select event_id from ops.auth_event_attempt where event_id = any($1::uuid[])';
      expect((await db.query(touched, [later])).rows).toEqual([]);
      // The same rows, of a kind the worker knows.
      await db.query(`update ops.auth_event set type = 'passkey_removed' where id = any($1::uuid[])`, [later]);
      expect(await app.services.authEventDelivery.run()).toMatchObject({ delivered: 2, unknown: 0 });
      expect(await app.services.authEventDelivery.run()).toMatchObject({ delivered: 0, unknown: 0 });
      expect(alertsTo(m.token).map((n) => n.template)).toEqual(['security.new_device_sign_in', 'security.passkey_removed', 'security.passkey_removed']);
    } finally {
      await db.query(`delete from ops.auth_event where type = 'kind_of_a_later_release'`);
      await db.query(`alter table ops.auth_event add constraint auth_event_type_check ${rows[0]!.def}`);
    }
  });
});

describe('T-1846: a security alert is in the member\'s language (REQ-NOT-001)', () => {
  const chose = (partyId: string) => new PostgresPreferenceStore(db).set(partyId, { language: 'he' }, NOW);
  const newDevice = (partyId: string, deviceId: string): AuthEvent => ({ type: 'new_device_sign_in', partyId, deviceId, at: NOW.toISOString() });
  const languageRead = (answer: () => Promise<never>): Database => ({
    transaction: (fn) => db.transaction(fn),
    query: <R>(text: string, params?: readonly unknown[]) => (text.includes('legal.consent') ? answer() : db.query<R>(text, params)),
  });

  it('a device still owed the alert gets it once, under the retry key, in the language of that moment; an accepted one is not sent again after a change of language', async () => {
    await app.services.authEventDelivery.run();
    let now = NOW;
    const partyId = crypto.randomUUID();
    const [ok, limited] = ['ExponentPushToken[lang-ok]', 'ExponentPushToken[lang-rl]'];
    for (const [deviceId, token] of [['ok-lang', ok], ['rl-lang', limited]] as const) {
      await app.services.identity.upsertDevice({ partyId, deviceId, firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: token });
    }
    await new PostgresPreferenceStore(db).set(partyId, { language: 'en' }, NOW);
    await app.services.authEvents.emit(newDevice(partyId, 'new-lang'));
    // Idempotent by key: a key answers its first result again. `limited` is rate limited once.
    const byKey = new Map<string, Delivery>();
    const out: [string, string, string][] = [];
    let limits = 1;
    const port: NotifyPort = {
      send: async (n, k) => {
        const prior = byKey.get(k);
        if (prior) return prior;
        const refused = n.to === limited && limits-- > 0;
        const d: Delivery = refused ? { messageId: `l${byKey.size}`, channel: 'push', status: 'failed', failureCode: 'RATE_LIMITED' } : { messageId: `l${byKey.size}`, channel: 'push', status: 'sent' };
        if (!refused) out.push([n.to, n.locale, k]);
        byKey.set(k, d);
        return d;
      },
      getDelivery: (id) => host.simulators.notify.getDelivery(id),
    };
    const consumer = new AuthEventDelivery({ db, identity: app.services.identity, notify: () => port, clock: { now: () => now }, metrics: { put: () => undefined } });
    expect(await consumer.run()).toMatchObject({ delivered: 0, failed: 1 });
    await chose(partyId);
    now = new Date(now.getTime() + authEventBackoffMs(1));
    expect(await consumer.run()).toMatchObject({ delivered: 1, failed: 0 });
    const id = (await db.query<{ id: string }>('select id from ops.auth_event where party_id = $1', [partyId])).rows[0]!.id;
    const base = (deviceId: string) => `auth-event:${id}:${sha256Url(deviceId).slice(0, 22)}`;
    expect(out).toEqual([
      [ok, 'en', base('ok-lang')],
      [limited, 'he', `${base('rl-lang')}:r1`],
    ]);
    expect([...byKey.keys()].sort()).toEqual([base('ok-lang'), base('rl-lang'), `${base('rl-lang')}:r1`].sort());
  });

  it('Hebrew for a member who chose it', async () => {
    const m = await member('he1', '+972501846001');
    await chose(m.partyId);
    await app.services.authEvents.emit(newDevice(m.partyId, 'tablet-he1'));
    await app.services.authEventDelivery.run();
    expect(alertsTo(m.token).map((n) => [n.template, n.locale])).toEqual([['security.new_device_sign_in', 'he']]);
  });

  it.each([
    ['fails', 'he2', '+972501846002', () => Promise.reject(new Error('connection lost'))],
    ['does not answer', 'he3', '+972501846003', () => new Promise<never>(() => undefined)],
  ] as const)('English when the read fails, and the alert still goes out in the same run (the read %s)', async (_name, tag, phone, answer) => {
    await app.services.authEventDelivery.run();
    const m = await member(tag, phone);
    await chose(m.partyId);
    await app.services.authEvents.emit(newDevice(m.partyId, `tablet-${tag}`));
    const consumer = new AuthEventDelivery({ db: languageRead(answer), identity: app.services.identity, notify: () => host.simulators.notify, clock: { now: () => NOW }, metrics: { put: () => undefined } });
    expect(await consumer.run()).toMatchObject({ delivered: 1, failed: 0 });
    expect(alertsTo(m.token).map((n) => [n.template, n.category, n.locale])).toEqual([['security.new_device_sign_in', 'security', 'en']]);
  });
});

describe('a push key names the token of its device (T-2175, TST-NOT-001)', () => {
  const kinds = [
    ['new_device_sign_in', 'nd', {}],
    ['passkey_added', 'pk', { credentialId: 'cred-tk' }],
  ] as const;

  it.each(kinds)('%s: a token that changes between two tries is sent to, and the same token gets one notice', async (type, tag, extra) => {
    // The first moment an event is keyed by token too.
    const at = new Date('2026-12-26T00:00:00Z');
    let now = at;
    const partyId = crypto.randomUUID();
    const [first, second, steady, slow] = ['first', 'second', 'steady', 'slow'].map((n) => `ExponentPushToken[tk-${tag}-${n}]`) as [string, string, string, string];
    const device = async (deviceId: string, pushToken: string) => app.services.identity.upsertDevice({ partyId, deviceId, firstSeenAt: at.toISOString(), lastSeenAt: at.toISOString(), pushToken });
    await device(`changing-${tag}`, first);
    await device(`steady-${tag}`, steady);
    await device(`slow-${tag}`, slow);
    await app.services.authEvents.emit({ type, partyId, deviceId: `new-${tag}`, at: at.toISOString(), ...extra } as AuthEvent);
    // Idempotent by key. The first token is refused for good; `slow` is rate limited once, so the event is tried again.
    const byKey = new Map<string, Delivery>();
    const reached: string[] = [];
    let limits = 1;
    const port: NotifyPort = {
      send: async (n, k) => {
        const prior = byKey.get(k);
        if (prior) return prior;
        const failureCode = n.to === first ? 'INVALID_RECIPIENT' : n.to === slow && limits-- > 0 ? 'RATE_LIMITED' : undefined;
        const d: Delivery = { messageId: `t${byKey.size}`, channel: 'push', ...(failureCode ? { status: 'failed', failureCode } : { status: 'sent' }) };
        if (!failureCode && n.to.includes(`tk-${tag}-`)) reached.push(n.to);
        byKey.set(k, d);
        return d;
      },
      getDelivery: (id) => host.simulators.notify.getDelivery(id),
    };
    const consumer = new AuthEventDelivery({ db, identity: app.services.identity, notify: () => port, clock: { now: () => now }, metrics: { put: () => undefined } });
    await consumer.run();
    expect(reached).toEqual([steady]);
    await device(`changing-${tag}`, second);
    now = new Date(at.getTime() + authEventBackoffMs(1));
    await consumer.run();
    expect([...reached].sort()).toEqual([second, slow, steady].sort());
    const id = (await db.query<{ id: string }>('select id from ops.auth_event where party_id = $1', [partyId])).rows[0]!.id;
    const keyOf = (deviceId: string, token: string) => `auth-event:${id}:${sha256Url(deviceId).slice(0, 22)}:${sha256Url(token).slice(0, 16)}`;
    expect([...byKey.keys()].filter((k) => k.startsWith(`auth-event:${id}:`)).sort()).toEqual(
      [keyOf(`changing-${tag}`, first), keyOf(`changing-${tag}`, second), keyOf(`steady-${tag}`, steady), keyOf(`slow-${tag}`, slow), `${keyOf(`slow-${tag}`, slow)}:r1`].sort(),
    );
  });
});
