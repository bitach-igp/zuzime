// TST-WAL-003, TST-NOT-001 load notices (T-1782, REQ-WAL-003, REQ-NOT-001): the member is told once when a bank or payment-page load is released, returned or
// fails. Real loads over the funding simulator in PGlite, told by the sweep through a real NotifyService, the Postgres preference store and the NotifySimulator.
// Each test works in its own stretch of days, so no sweep meets an earlier test's loads inside its 48 hour window.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ExpoPushNotifyAdapter } from '@zuz/adapters';
import { format, money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, NotifyError, NotifyService, NotifySimulator, type AdvanceableClock, type Delivery, type Notification } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { InMemoryIdentityRepository } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { Transfer } from '../transfers/service.ts';
import { PAGE_EXPIRED } from './load-cases.ts';
import { LOAD_NOTICE_MAX_PAGES, LOAD_NOTICE_MAX_THROWS, LoadNotices, type LoadNoticesDeps } from './load-notices.ts';
import type { LoadInput } from './loads.ts';
import { MEMBER_CLOSED } from './member-closed.ts';
import { PER_DIEM_RAIL, RAIL_MARKER } from './per-diem-topup.ts';

const HOUR = 3_600_000;
const START = Date.parse('2026-11-02T09:00:00Z');

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let identity: InMemoryIdentityRepository;
let port: Channel;
let notices: LoadNotices;
let notify: NotifyService;
let clock: Date;
let now: Date;
let day = 0;
let seq = 0;

/** The simulator, with a send that can throw once and a push that can be answered `failed`. */
class Channel extends NotifySimulator {
  throwNext = 0;
  failPush = false;
  throwSms = 0;
  keys: string[] = [];
  override async send(n: Notification, key: string): Promise<Delivery> {
    this.keys.push(key);
    if (this.throwNext > 0) {
      this.throwNext -= 1;
      throw new NotifyError('PROVIDER_UNAVAILABLE', 'Simulated channel outage');
    }
    if (n.channel === 'sms' && this.throwSms > 0) {
      this.throwSms -= 1;
      throw new NotifyError('PROVIDER_UNAVAILABLE', 'Simulated SMS outage');
    }
    if (n.channel === 'push' && this.failPush) return { messageId: `msg-failed-${this.keys.length}`, channel: 'push', status: 'failed', failureCode: 'INVALID_RECIPIENT' };
    return super.send(n, key);
  }
}

/** The notify key of a load's push: it names the token by a hash. */
const pushKey = (t: { id: string }, token: string) => `load-notice:${t.id}:failed:push:${createHash('sha256').update(token).digest('hex').slice(0, 16)}`;

const flags = new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true });

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(new Date(START).toISOString()) as AdvanceableClock);
  app = createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, flags });
  await app.services.plans.ensurePlan('club', 'Zuz');
  await app.services.plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
}, 60_000);
afterAll(() => db.close());

beforeEach(() => {
  day += 10;
  now = new Date(START + day * 24 * HOUR);
  clock = now;
  identity = new InMemoryIdentityRepository();
  port = new Channel();
  notify = new NotifyService(port, new PostgresPreferenceStore(db), () => clock);
  notices = build();
});

const build = (over: Partial<LoadNoticesDeps> = {}) => new LoadNotices({ db, flags, market: 'US', identity, notify, ...over });
const sweep = (at: Date = now, n: LoadNotices = notices) => {
  clock = at;
  return n.sweep(at);
};
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const counts = (c: Partial<Record<'scanned' | 'sent' | 'deferred' | 'suppressed' | 'failed' | 'waiting', number>> = {}) => ({ scanned: 0, sent: 0, deferred: 0, suppressed: 0, failed: 0, ...c });

interface Person {
  id: string;
  phone: string;
}
async function person(): Promise<Person> {
  const id = uuidv7(now);
  const phone = `+1212555${String(1000 + seq++)}`;
  await identity.createUser({ partyId: id, phone, status: 'active', roles: [] } as unknown as Parameters<InMemoryIdentityRepository['createUser']>[0]);
  return { id, phone };
}
async function funded(): Promise<{ funder: Person; member: Person }> {
  const funder = await person();
  const member = await person();
  const m = await app.services.memberships.create({ idempotencyKey: `m-${member.id}`, memberPartyId: member.id, funderPartyId: funder.id, funderEmail: 'f@example.com', planCode: 'club' }, now);
  await app.services.memberships.setStatus(m.id, 'active', now);
  return { funder, member };
}

const USD = (n: bigint) => money(n, 'USD');
/** A load through the service over the funding simulator: a bank load comes back on hold, `pm_declined` fails it unheld. */
async function load(payer: Person, member: Person = payer, o: { method?: 'ach' | 'apple_pay'; pm?: string; minor?: string; purse?: 'ILS' } = {}): Promise<Transfer> {
  const key = `notice-load-${seq++}`;
  await app.services.loads.request(payer.id, { memberPartyId: member.id, amount: { minor: o.minor ?? '10000', currency: 'USD' }, method: o.method ?? 'ach', paymentMethodId: o.pm ?? 'pm_bank', ...(o.purse ? { purseCurrency: o.purse } : {}) }, key, now);
  return (await app.services.transfers.byKey(key))!;
}
/** A load as the workflow leaves it before the vendor answers, for the ends the simulator's pull does not reach. */
async function submitted(party: Person, input: Partial<LoadInput> = {}): Promise<Transfer> {
  const t = await app.services.loads.begin({ payerPartyId: party.id, memberPartyId: party.id, method: 'hosted', amount: USD(10_000n), ...input }, `notice-load-${seq++}`, now);
  return app.services.loads.submit(t, now);
}
const release = (t: Transfer) => app.services.loads.release(t, now);
const returned = (t: Transfer, code = 'R01_INSUFFICIENT') => app.services.loads.fail(t, code, now);

const marker = async (t: Transfer) => (await db.query<{ value: string }>(`select value from ops.workflow_marker where kind = 'load_notice' and subject_id = $1`, [t.id])).rows[0]?.value;
const tries = async (t: Transfer) => (await db.query<{ seq: number }>(`select seq from ops.workflow_marker where kind = 'load_notice_try' and subject_id = $1 order by seq`, [t.id])).rows.map((r) => r.seq);
const sms = (who: Person, template: string, t: Transfer, m = t.amount) => ({ channel: 'sms', to: who.phone, template, locale: 'en', category: 'money', data: { amount: format(m), transferId: t.id } });
const messages = () => port.sent.map(({ messageId: _id, ...m }) => m);

describe('TST-WAL-003 load notices (T-1782)', () => {
  it('a held load released, a held load returned and an unheld bank load failed each give one message, to the right person', async () => {
    const a = await person();
    const b = await person();
    const c = await person();
    const held = await load(a);
    const back = await load(b, b, { minor: '2500' });
    expect([held.state, back.state]).toEqual(['pending_hold', 'pending_hold']);
    await release(held);
    await returned(back);
    const failed = await load(c, c, { pm: 'pm_declined', minor: '700' });
    expect(failed.state).toBe('failed');

    expect(await sweep()).toEqual(counts({ scanned: 3, sent: 3 }));
    expect(messages()).toEqual(expect.arrayContaining([sms(a, 'wallet.load.released', held), sms(b, 'wallet.load.returned', back), sms(c, 'wallet.load.failed', failed)]));
    expect(port.sent).toHaveLength(3);
    expect([...port.keys].sort()).toEqual([`load-notice:${held.id}:released`, `load-notice:${back.id}:returned`, `load-notice:${failed.id}:failed`].sort());
    expect(await Promise.all([held, back, failed].map(marker))).toEqual(['released', 'returned', 'failed']);
    // Neither the failure code nor the provider travels.
    expect(JSON.stringify(port.sent)).not.toMatch(/R01_INSUFFICIENT|DECLINED|simulator/i);
  });

  it('a second and a third sweep send nothing, and a load still on hold sends nothing', async () => {
    const a = await person();
    const held = await load(a);
    expect(await sweep()).toEqual(counts());
    expect(port.sent).toHaveLength(0);
    await release(held);
    expect(await sweep()).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(await sweep()).toEqual(counts());
    expect(await sweep(new Date(now.getTime() + HOUR))).toEqual(counts());
    expect(port.sent).toHaveLength(1);
  });

  it('a funder pays for a member: the release goes to the member, a return and a failure to the funder, and no message names the other', async () => {
    const { funder, member } = await funded();
    const held = await load(funder, member);
    const back = await load(funder, member, { minor: '2500' });
    await release(held);
    await returned(back);
    const failed = await load(funder, member, { pm: 'pm_declined', minor: '700' });

    expect(await sweep()).toEqual(counts({ scanned: 3, sent: 3 }));
    expect(messages()).toEqual(expect.arrayContaining([sms(member, 'wallet.load.released', held), sms(funder, 'wallet.load.returned', back), sms(funder, 'wallet.load.failed', failed)]));
    expect(port.sent).toHaveLength(3);
    for (const m of port.sent) {
      const other = m.to === member.phone ? funder : member;
      expect(JSON.stringify(m)).not.toContain(other.id);
      expect(JSON.stringify(m)).not.toContain(other.phone);
    }
  });

  it('a release of a converted load tells what reached the purse, and a return tells the payer what they paid', async () => {
    await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, now);
    const own = await person();
    const { funder, member } = await funded();
    const mine = await load(own, own, { purse: 'ILS' });
    const theirs = await load(funder, member, { purse: 'ILS', minor: '2500' });
    const back = await load(funder, member, { purse: 'ILS', minor: '700' });
    await release(mine);
    await release(theirs);
    await returned(back);
    expect([mine, theirs].map((t) => t.conversion!.received.currency)).toEqual(['ILS', 'ILS']);

    expect(await sweep()).toEqual(counts({ scanned: 3, sent: 3 }));
    expect(messages()).toEqual(expect.arrayContaining([sms(own, 'wallet.load.released', mine, mine.conversion!.received), sms(member, 'wallet.load.released', theirs, theirs.conversion!.received), sms(funder, 'wallet.load.returned', back)]));
    expect(back.amount).toEqual(USD(700n));
  });

  it('a payment-page load that fails is told', async () => {
    const a = await person();
    const t = await returned(await submitted(a), 'VENDOR_FAILED');
    expect(await sweep()).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', t)]);
  });

  it('a bank or payment-page load that settled with no hold gets no released notice', async () => {
    const a = await person();
    const t = await submitted(a);
    const settled = await app.services.loads.settle(t, { loadId: `load-direct-${seq++}`, method: 'hosted', amount: t.amount, status: 'succeeded' }, t.idempotencyKey, now);
    expect(settled.state).toBe('settled');
    expect(await sweep()).toEqual(counts());
    expect(port.keys).toHaveLength(0);
  });

  it('is not told: a card load, an expired page, a closed account or an institution pull', async () => {
    const a = await person();
    expect((await load(a, a, { method: 'apple_pay', pm: 'pm_declined' })).state).toBe('failed');
    await returned(await submitted(a), PAGE_EXPIRED);
    await returned(await submitted(a), MEMBER_CLOSED);
    const held = await load(a);
    await returned(held, MEMBER_CLOSED);
    await returned(await submitted(a, { kind: 'deposit', method: 'ach' }), 'R01');
    expect(await sweep()).toEqual(counts());
    expect(port.sent).toHaveLength(0);
  });

  it('is not told of a return of a load refused because the account closed, held or not', async () => {
    const a = await person();
    const users = new PostgresIdentityRepository(db, createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) }));
    await users.createUser({ partyId: a.id, phone: a.phone, status: 'active', roles: [], createdAt: now.toISOString() } as unknown as Parameters<InMemoryIdentityRepository['createUser']>[0]);
    const held = await load(a);
    const unheld = await submitted(a, { method: 'ach' });
    await users.setUserStatus(a.id, 'closed');
    // The vendor still holds the money: both are booked to suspense and stay open until the bank's return.
    const refused = await release(held);
    const notHeld = await app.services.loads.hold(unheld, new Date(now.getTime() + 72 * HOUR).toISOString(), now);
    expect([refused.state, notHeld.state]).toEqual(['pending_hold', 'submitted']);
    expect((await returned(refused)).failureCode).toBe('R01_INSUFFICIENT');
    expect((await returned(notHeld)).failureCode).toBe('R01_INSUFFICIENT');
    expect(await sweep()).toEqual(counts());
    expect(port.keys).toHaveLength(0);
  });

  it('is not told of a change older than 48 hours', async () => {
    const a = await person();
    await load(a, a, { pm: 'pm_declined' });
    expect(await sweep(new Date(now.getTime() + 48 * HOUR + 1))).toEqual(counts());
    expect(await sweep(new Date(now.getTime() + 48 * HOUR))).toEqual(counts({ scanned: 1, sent: 1 }));
  });

  it("reads only this market's loads, oldest first", async () => {
    const a = await person();
    const b = await person();
    const first = await load(a, a, { pm: 'pm_declined' });
    now = new Date(now.getTime() + HOUR);
    const second = await load(b, b, { pm: 'pm_declined' });
    expect(await sweep(now, build({ market: 'IL' }))).toEqual(counts());
    expect(await sweep(now, build({ page: 1 }))).toEqual(counts({ scanned: 2, sent: 2 }));
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', first), sms(b, 'wallet.load.failed', second)]);
  });

  it('with the flag off makes no query and no send', async () => {
    await load(await person(), undefined, { pm: 'pm_declined' });
    let queries = 0;
    const counted: Database = { query: ((...args: Parameters<Database['query']>) => (queries++, db.query(...args))) as Database['query'], transaction: (f) => db.transaction(f) };
    expect(await sweep(now, build({ db: counted, flags: new StaticFlags() }))).toEqual(counts());
    expect(queries).toBe(0);
    expect(port.keys).toHaveLength(0);
  });
});

// T-2091 (REQ-WAL-016): a load on the per-diem rail. Its credit is told by the per-diem notices, so `released` would tell the same money twice.
describe('TST-WAL-016 load notices of a rail load (T-2091)', () => {
  /** A rail load by the events per-diem-load.ts applies, with no journal: collected, held (a card one until now), and over its hold when `due`. */
  async function rail(who: Person, o: { holdMs?: number; due?: boolean; marked?: string } = {}): Promise<Transfer> {
    const t = await submitted(who);
    await putMarker(db, { kind: RAIL_MARKER, subjectId: t.id, value: o.marked ?? PER_DIEM_RAIL });
    const { transfers } = app.services;
    const held = await transfers.apply(t.id, 'hold', now, { holdReleasesAt: new Date(now.getTime() + (o.holdMs ?? 0)) });
    return o.due === false ? held : transfers.apply(t.id, 'release_hold', now);
  }
  const end = (t: Transfer) => app.services.transfers.apply(t.id, 'settle', now, { reason: 'topped up' });
  const back = (t: Transfer) => app.services.transfers.apply(t.id, 'fail', now, { failureCode: 'RETURNED' });

  it('a settled one gets no load notice, by card or by bank, and a purse load released beside it still gets its own', async () => {
    const a = await person();
    const card = await end(await rail(a));
    const bank = await end(await rail(a, { holdMs: 72 * HOUR }));
    expect([card.state, bank.state]).toEqual(['settled', 'settled']);
    const purse = await load(a);
    await release(purse);
    expect(await sweep()).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(messages()).toEqual([sms(a, 'wallet.load.released', purse)]);
    expect(await Promise.all([card, bank].map(marker))).toEqual([undefined, undefined]);
  });

  it('one that came back gets one notice, in its hold days or while it waited for its top-up', async () => {
    const a = await person();
    const b = await person();
    const inHold = await back(await rail(a, { holdMs: 72 * HOUR, due: false }));
    const waiting = await back(await rail(b));
    expect(await sweep()).toEqual(counts({ scanned: 2, sent: 2 }));
    expect(await sweep()).toEqual(counts());
    expect(port.sent).toHaveLength(2);
    expect(messages()).toEqual(expect.arrayContaining([sms(a, 'wallet.load.returned', inHold), sms(b, 'wallet.load.returned', waiting)]));
  });

  it('one that failed before it was collected gets one notice', async () => {
    const a = await person();
    const t = await submitted(a);
    await putMarker(db, { kind: RAIL_MARKER, subjectId: t.id, value: PER_DIEM_RAIL });
    await back(t);
    expect(await sweep()).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', t)]);
  });

  it('only the per-diem rail is left out: a load marked with another one is told of its release', async () => {
    const a = await person();
    const t = await end(await rail(a, { marked: 'another' }));
    expect(await sweep()).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(messages()).toEqual([sms(a, 'wallet.load.released', t)]);
  });
});

describe('TST-NOT-001 load notices (T-1782)', () => {
  const failedLoad = async (who?: Person) => {
    const a = who ?? (await person());
    return { a, t: await load(a, a, { pm: 'pm_declined' }) };
  };
  const device = (a: Person, pushToken: string, lastSeenAt: Date = now, deviceId = 'phone-1') => identity.upsertDevice({ partyId: a.id, deviceId, pushToken, firstSeenAt: lastSeenAt.toISOString(), lastSeenAt: lastSeenAt.toISOString() });

  it('an opted-out member is marked and not sent', async () => {
    const { a, t } = await failedLoad();
    await new PostgresPreferenceStore(db).set(a.id, { optOut: ['money'] }, now);
    await device(a, 'ExponentPushToken[opted]');
    expect(await sweep()).toEqual(counts({ scanned: 1, suppressed: 1 }));
    expect(port.keys).toHaveLength(0);
    expect(await marker(t)).toBe('failed');
    expect(await sweep()).toEqual(counts());
  });

  it('a member whose money channels leave push out goes by SMS', async () => {
    const { a, t } = await failedLoad();
    await new PostgresPreferenceStore(db).set(a.id, { channels: { money: ['sms'] } }, now);
    await device(a, 'ExponentPushToken[unused]');
    expect(await sweep()).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', t)]);
  });

  it('quiet hours are not marked, and the notice goes in the morning', async () => {
    const { a, t } = await failedLoad();
    const night = new Date(now.getTime() + 12 * HOUR + 30 * 60_000); // 21:30Z, 23:30 in Jerusalem
    await new PostgresPreferenceStore(db).set(a.id, { timeZone: 'Asia/Jerusalem', quietHours: { start: '23:00', end: '07:00' } }, now);
    expect(await sweep(night)).toEqual(counts({ scanned: 1, deferred: 1 }));
    expect(port.sent).toHaveLength(0);
    expect(await marker(t)).toBeUndefined();
    expect(await tries(t)).toEqual([]);
    expect(await sweep(new Date(night.getTime() + 9 * HOUR))).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', t)]);
  });

  /** 23:30 in Jerusalem for a member with quiet hours, and a registered device. */
  const atNight = async () => {
    const { a, t } = await failedLoad();
    await new PostgresPreferenceStore(db).set(a.id, { timeZone: 'Asia/Jerusalem', quietHours: { start: '23:00', end: '07:00' } }, now);
    await device(a, 'ExponentPushToken[night]');
    return { a, t, night: new Date(now.getTime() + 12 * HOUR + 30 * 60_000) };
  };

  it('a push at night goes at once and is marked', async () => {
    const { a, t, night } = await atNight();
    expect(await sweep(night)).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(messages()).toEqual([{ ...sms(a, 'wallet.load.failed', t), channel: 'push', to: 'ExponentPushToken[night]' }]);
    expect(await marker(t)).toBe('failed');
    expect(await sweep(new Date(night.getTime() + 9 * HOUR))).toEqual(counts());
    expect(port.sent).toHaveLength(1);
  });

  it('a failed push at night: the SMS goes in the morning, once', async () => {
    const { a, t, night } = await atNight();
    port.failPush = true;
    expect(await sweep(night)).toEqual(counts({ scanned: 1, deferred: 1 }));
    expect(port.keys).toEqual([pushKey(t, 'ExponentPushToken[night]')]); // the push was tried at night
    expect(port.sent).toHaveLength(0);
    expect(await marker(t)).toBeUndefined();
    const morning = new Date(night.getTime() + 9 * HOUR);
    expect(await sweep(morning)).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(await sweep(morning)).toEqual(counts());
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', t)]);
  });

  it('a token refused at night is cleared, the next token gets the push on the next run and stays, and no SMS follows', async () => {
    const { a, t, night } = await atNight();
    // The Expo adapter over a fake transport, ONE instance for both runs: it answers a repeated key from its store.
    const asked: string[] = [];
    const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
      const [m] = JSON.parse(String(init?.body)) as { to: string }[];
      asked.push(m!.to);
      const ticket = m!.to === 'ExponentPushToken[night]' ? { status: 'error', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: randomUUID() };
      return new Response(JSON.stringify({ data: [ticket] }));
    }) as typeof globalThis.fetch;
    const expo = new ExpoPushNotifyAdapter({ templates: { 'wallet.load.failed': { title: { en: 't', he: 't' }, body: { en: 'b', he: 'b' } } }, fetch });
    const over = build({ notify: new NotifyService({ send: (n, key) => (n.channel === 'push' ? expo.send(n, key) : port.send(n, key)), getDelivery: (id) => expo.getDelivery(id) }, new PostgresPreferenceStore(db), () => clock) });

    expect(await sweep(night, over)).toEqual(counts({ scanned: 1, deferred: 1 }));
    expect((await identity.listDevices(a.id))[0]!.pushToken).toBeUndefined();
    await device(a, 'ExponentPushToken[next]');
    expect(await sweep(night, over)).toEqual(counts({ scanned: 1, sent: 1 }));
    expect((await identity.listDevices(a.id))[0]!.pushToken).toBe('ExponentPushToken[next]');
    expect(await marker(t)).toBe('failed');
    expect(await sweep(new Date(night.getTime() + 9 * HOUR), over)).toEqual(counts());
    expect(asked).toEqual(['ExponentPushToken[night]', 'ExponentPushToken[next]']);
    expect(port.sent).toHaveLength(0);
  });

  it('pushes to the most recently seen device with a token, and sends no SMS', async () => {
    const { a, t } = await failedLoad();
    await device(a, 'ExponentPushToken[older]', new Date(now.getTime() - 24 * HOUR), 'phone-1');
    await device(a, 'ExponentPushToken[newer]', now, 'phone-2');
    expect(await sweep()).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(messages()).toEqual([{ ...sms(a, 'wallet.load.failed', t), channel: 'push', to: 'ExponentPushToken[newer]' }]);
    expect(port.keys).toEqual([pushKey(t, 'ExponentPushToken[newer]')]);
  });

  it('a device unseen past the age limit is not pushed to', async () => {
    const { a, t } = await failedLoad();
    await device(a, 'ExponentPushToken[stale]', new Date(now.getTime() - 91 * 24 * HOUR));
    await sweep();
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', t)]);
  });

  it('a failed push falls back to one SMS and the refused token is cleared', async () => {
    const { a, t } = await failedLoad();
    await device(a, 'ExponentPushToken[gone]');
    port.failPush = true;
    expect(await sweep()).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', t)]);
    expect((await identity.listDevices(a.id))[0]!.pushToken).toBeUndefined();
    expect(await sweep()).toEqual(counts());
    expect(port.sent).toHaveLength(1);
  });

  it('a thrown send writes no notice marker and a run after the wait sends it', async () => {
    const { t } = await failedLoad();
    port.throwNext = 1;
    expect(await sweep()).toEqual(counts({ scanned: 1, failed: 1 }));
    expect(await marker(t)).toBeUndefined();
    expect(await sweep(later(5))).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(await marker(t)).toBe('failed');
  });

  it('a push answered failed whose SMS throws is sent as exactly one SMS by a run after the wait', async () => {
    const { a, t } = await failedLoad();
    await device(a, 'ExponentPushToken[gone]');
    port.failPush = true;
    port.throwSms = 1;
    expect(await sweep()).toEqual(counts({ scanned: 1, failed: 1 }));
    expect(await marker(t)).toBeUndefined();
    expect(await sweep(later(5))).toEqual(counts({ scanned: 1, sent: 1 }));
    expect(await sweep(later(5))).toEqual(counts());
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', t)]);
  });

  /** `n` failed loads that cannot be read, each older than the good one that follows. */
  const behind = async (n: number) => {
    const bad = new Set<string>();
    for (let i = 0; i < n; i += 1) {
      bad.add((await failedLoad()).a.id);
      now = new Date(now.getTime() + 60_000);
    }
    const { a, t } = await failedLoad();
    const failing = { findUser: (id: string) => (bad.has(id) ? Promise.reject(new Error('unreadable')) : identity.findUser(id)), listDevices: identity.listDevices.bind(identity), clearPushTokenIf: identity.clearPushTokenIf.bind(identity) };
    return { a, t, run: () => sweep(now, build({ identity: failing, page: 1 })) };
  };

  it('a run reads past pages of rows that fail to the ones behind them', async () => {
    const { a, t, run } = await behind(3);
    expect(await run()).toEqual(counts({ scanned: 4, sent: 1, failed: 3 }));
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', t)]);
  });

  it('a run reads no more than the ceiling of pages', async () => {
    const { run } = await behind(LOAD_NOTICE_MAX_PAGES);
    expect(await run()).toEqual(counts({ scanned: LOAD_NOTICE_MAX_PAGES, failed: LOAD_NOTICE_MAX_PAGES }));
    expect(port.sent).toHaveLength(0);
  });

  it('a row that fails does not stop the next one', async () => {
    const { a: bad, t } = await failedLoad();
    now = new Date(now.getTime() + HOUR);
    const { a: good, t: next } = await failedLoad();
    const failing = { findUser: (id: string) => (id === bad.id ? Promise.reject(new Error('unreadable')) : identity.findUser(id)), listDevices: identity.listDevices.bind(identity), clearPushTokenIf: identity.clearPushTokenIf.bind(identity) };
    expect(await sweep(now, build({ identity: failing }))).toEqual(counts({ scanned: 2, sent: 1, failed: 1 }));
    expect(messages()).toEqual([sms(good, 'wallet.load.failed', next)]);
    expect(await marker(t)).toBeUndefined();
  });
});

describe('TST-WAL-003 load notices limits (T-1783)', () => {
  /** `n` failed loads, oldest first, one person each. */
  const several = async (n: number) => {
    const out: { a: Person; t: Transfer }[] = [];
    for (let i = 0; i < n; i += 1) {
      const a = await person();
      out.push({ a, t: await load(a, a, { pm: 'pm_declined' }) });
      now = new Date(now.getTime() + 60_000);
    }
    return out;
  };

  it('mayStart is asked before each load: false from the third tells two, leaves the rest unmarked, and the next sweep tells them', async () => {
    const loads = await several(4);
    let asked = 0;
    clock = now;
    expect(await notices.sweep(now, { mayStart: () => ++asked < 3 })).toEqual({ ...counts({ scanned: 4, sent: 2 }), stopped: 'budget' });
    expect(asked).toBe(3);
    expect(await Promise.all(loads.map((l) => marker(l.t)))).toEqual(['failed', 'failed', undefined, undefined]);
    expect(await sweep()).toEqual(counts({ scanned: 2, sent: 2 }));
    expect(port.sent).toHaveLength(4);
  });

  it('a few oldest loads that always throw do not stop the ones behind them, in one sweep or in the next ones', async () => {
    const bad = new Set((await several(5)).map((l) => l.a.id));
    const [first, second] = await several(2);
    const failing = { findUser: (id: string) => (bad.has(id) ? Promise.reject(new Error('unreadable')) : identity.findUser(id)), listDevices: identity.listDevices.bind(identity), clearPushTokenIf: identity.clearPushTokenIf.bind(identity) };
    const run = () => sweep(now, build({ identity: failing }));
    expect(await run()).toEqual(counts({ scanned: 7, sent: 2, failed: 5 }));
    const [third] = await several(1);
    expect(await run()).toEqual(counts({ scanned: 6, sent: 1, failed: 5 }));
    expect(await run()).toEqual(counts({ scanned: 5, failed: 5 }));
    expect(messages()).toEqual([first!, second!, third!].map((l) => sms(l.a, 'wallet.load.failed', l.t)));
  });

  it('fifty throws in a row stop the sweep, across pages too; forty-nine and an answer do not, and the count starts again', async () => {
    expect(LOAD_NOTICE_MAX_THROWS).toBe(50);
    const loads = await several(51);
    port.throwNext = 50;
    clock = now;
    expect(await build({ page: 20 }).sweep(now)).toEqual({ ...counts({ scanned: loads.length, failed: 50 }), stopped: 'errors' });
    expect(port.keys).toHaveLength(50);
    expect(await Promise.all(loads.map((l) => marker(l.t)))).toEqual(Array(51).fill(undefined));

    let calls = 0;
    const send: LoadNoticesDeps['notify']['send'] = (partyId, n, key) => (++calls === 50 ? notify.send(partyId, n, key) : Promise.reject(new Error('unreachable')));
    const report = await build({ notify: { send } }).sweep(later(5));
    expect(report).toEqual(counts({ scanned: 51, sent: 1, failed: 50 }));
    expect(report).not.toHaveProperty('stopped');
  }, 60_000);
});

describe('T-1845: a load notice is in the language of the person it goes to (REQ-NOT-001)', () => {
  const chose = (partyId: string, language: 'en' | 'he') => new PostgresPreferenceStore(db).set(partyId, { language }, new Date());
  async function consented(partyId: string, locale: 'en' | 'he') {
    await db.query(`insert into legal.document_version (doc_key, version, title_en, title_he, body_en, body_he, hash, material, published_by, effective_at, published_at) values ('terms', 1, 'T', 'T', 'b', 'b', 'h', true, $1, $2, $2) on conflict do nothing`, [uuidv7(), new Date('2026-10-01T00:00:00Z')]);
    await db.query(`insert into legal.consent (id, party_id, doc_key, version, hash, device_id, ip, locale, accepted_at) values ($1, $2, 'terms', 1, 'h', 'd1', null, $3, $4)`, [uuidv7(), partyId, locale, new Date('2026-10-02T00:00:00Z')]);
  }
  async function told(prepare: (partyId: string) => Promise<unknown>) {
    const a = await person();
    await prepare(a.id);
    const t = await load(a, a, { pm: 'pm_declined' });
    await sweep();
    return port.sent.filter((n) => n.data['transferId'] === t.id).map((n) => n.locale);
  }

  it('a member who chose Hebrew gets Hebrew', async () => {
    expect(await told((id) => chose(id, 'he'))).toEqual(['he']);
  });

  it('a member with a Hebrew consent and no choice gets Hebrew', async () => {
    expect(await told((id) => consented(id, 'he'))).toEqual(['he']);
  });

  it('a member with neither gets English', async () => {
    expect(await told(async () => undefined)).toEqual(['en']);
  });

  /** A funder pays for another member and the two read different languages: each load's notice, by its event, and who it went to. */
  async function between(funderReads: 'en' | 'he', memberReads: 'en' | 'he') {
    const { funder, member } = await funded();
    await chose(funder.id, funderReads);
    await chose(member.id, memberReads);
    const paid = await load(funder, member);
    await release(paid);
    const back = await load(funder, member);
    await returned(back);
    const declined = await load(funder, member, { pm: 'pm_declined' });
    await sweep();
    const notice = (t: Transfer) => port.sent.filter((n) => n.data['transferId'] === t.id).map((n) => ({ to: n.to, template: n.template, locale: n.locale }));
    return { funder, member, released: notice(paid), returned: notice(back), failed: notice(declined) };
  }

  it('a funder pays for a member: each notice is in the language of the party it goes to', async () => {
    for (const [funderReads, memberReads] of [['he', 'en'], ['en', 'he']] as const) {
      const r = await between(funderReads, memberReads);
      expect(r.released).toEqual([{ to: r.member.phone, template: 'wallet.load.released', locale: memberReads }]);
      expect(r.returned).toEqual([{ to: r.funder.phone, template: 'wallet.load.returned', locale: funderReads }]);
      expect(r.failed).toEqual([{ to: r.funder.phone, template: 'wallet.load.failed', locale: funderReads }]);
    }
  });
});

describe('T-1848: a load notice carries the amount as text (REQ-NOT-001)', () => {
  const texts = {
    en: { released: '\u20aa4,533.39', returned: '$1,234.50', failed: '$0.07' },
    he: { released: '\u20674,533.39\u00a0\u20aa\u2069', returned: '\u20671,234.50\u00a0$\u2069', failed: '\u20670.07\u00a0$\u2069' },
  } as const;

  it.each(['en', 'he'] as const)('the text carries the formatted amount and no minor units; a converted load that is released shows what reached the purse (%s)', async (language) => {
    const a = await person();
    await new PostgresPreferenceStore(db).set(a.id, { language }, new Date());
    await app.services.rates.publishFromPort('USD/ILS', 3_700_000n, now);
    const converted = await load(a, a, { purse: 'ILS', minor: '123450' });
    expect(converted.conversion!.received).toEqual(money(453_339n, 'ILS'));
    await release(converted);
    const back = await load(a, a, { minor: '123450' });
    await returned(back);
    const declined = await load(a, a, { pm: 'pm_declined', minor: '7' });
    expect(await sweep()).toMatchObject({ sent: 3 });
    const data = new Map(port.sent.map((n) => [n.template, n.data]));
    expect(data).toEqual(new Map([
      ['wallet.load.released', { amount: texts[language].released, transferId: converted.id }],
      ['wallet.load.returned', { amount: texts[language].returned, transferId: back.id }],
      ['wallet.load.failed', { amount: texts[language].failed, transferId: declined.id }],
    ]));
  });

  it('a push carries the same text as the SMS that follows it', async () => {
    const a = await person();
    await identity.upsertDevice({ partyId: a.id, deviceId: 'd1', firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString(), pushToken: 'ExponentPushToken[amount]' });
    const sent: Notification[] = [];
    const send = port.send.bind(port);
    port.send = (n, key) => (sent.push(n), send(n, key));
    port.failPush = true;
    const t = await load(a, a, { pm: 'pm_declined', minor: '2500' });
    await sweep();
    expect(sent.map((n) => [n.channel, n.data])).toEqual([['push', { amount: '$25.00', transferId: t.id }], ['sms', { amount: '$25.00', transferId: t.id }]]);
  });
});

describe('TST-NOT-001 TST-WAL-002 load notices: a send with no answer waits before the next try (T-2152)', () => {
  const failedLoad = async () => {
    const a = await person();
    return { a, t: await load(a, a, { pm: 'pm_declined' }) };
  };
  /** A push, which quiet hours never hold back, so the sends follow the waits alone. */
  const byPush = (a: Person) => identity.upsertDevice({ partyId: a.id, deviceId: 'phone-1', pushToken: 'ExponentPushToken[waits]', firstSeenAt: now.toISOString(), lastSeenAt: now.toISOString() });
  /** A sweep every 5 minutes from `now`, past the 48 hour lookback: the minutes at which the channel was asked, and the notices sent. */
  const everyFiveMinutes = async (answersFrom = Number.POSITIVE_INFINITY) => {
    const asked: number[] = [];
    let sent = 0;
    for (let minute = 0; minute <= 50 * 60; minute += 5) {
      port.throwNext = minute < answersFrom ? 1_000 : 0;
      const before = port.keys.length;
      sent += (await sweep(later(minute))).sent;
      for (let i = before; i < port.keys.length; i += 1) asked.push(minute);
    }
    return { asked, sent };
  };

  it('a channel that throws for 48 hours is asked after 5, 15 and 60 minutes and then every 4 hours, under one key, the last time inside the lookback', async () => {
    const { a, t } = await failedLoad();
    await byPush(a);
    const { asked, sent } = await everyFiveMinutes();
    expect(sent).toBe(0);
    expect(asked).toEqual([0, 5, 20, 80, ...Array.from({ length: 11 }, (_, i) => 80 + 240 * (i + 1))]);
    expect(asked.length).toBeLessThanOrEqual(16);
    expect(asked.at(-1)).toBeLessThanOrEqual(48 * 60);
    expect(asked.at(-1)).toBeGreaterThan(44 * 60);
    expect(new Set(port.keys)).toEqual(new Set([`load-notice:${t.id}:failed:push:${createHash('sha256').update('ExponentPushToken[waits]').digest('hex').slice(0, 16)}`]));
    expect(await tries(t)).toEqual(Array.from({ length: 15 }, (_, i) => i));
    expect(await marker(t)).toBeUndefined();
  }, 60_000);

  it('a channel that answers after 2 hours gets one notice', async () => {
    const { a, t } = await failedLoad();
    await byPush(a);
    const { asked, sent } = await everyFiveMinutes(120);
    expect(asked).toEqual([0, 5, 20, 80, 320]);
    expect(sent).toBe(1);
    expect(messages()).toEqual([{ ...sms(a, 'wallet.load.failed', t), channel: 'push', to: 'ExponentPushToken[waits]' }]);
    expect(await marker(t)).toBe('failed');
  }, 60_000);

  it('a hundred waiting rows take no place in a page and no part of the errors in a row, and a fresh one behind them is sent', async () => {
    for (let i = 0; i < 100; i += 1) {
      await failedLoad();
      now = new Date(now.getTime() + 1_000);
    }
    port.throwNext = 100;
    expect(await sweep()).toEqual({ ...counts({ scanned: 100, failed: LOAD_NOTICE_MAX_THROWS }), stopped: 'errors' });
    // The fifty that wait are not read, so the next fifty are reached and the run does not end on their errors.
    expect(await sweep()).toEqual(counts({ scanned: 50, failed: 50, waiting: 50 }));
    now = new Date(now.getTime() + 1_000);
    const { a, t } = await failedLoad();
    expect(await sweep(now, build({ page: 1 }))).toEqual(counts({ scanned: 1, sent: 1, waiting: 100 }));
    expect(messages()).toEqual([sms(a, 'wallet.load.failed', t)]);
  }, 120_000);
});
