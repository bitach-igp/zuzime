// TST-ESIM-003: low data (under 20%) and expiry (3 days) trigger notifications. Given usage 81%,
// one push.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { EsimSimulator, IdempotencyStore, NotifyError, NotifySimulator, fixedClock, type AdvanceableClock, type Delivery, type Market, type Notification, type NotifyPort } from '@zuz/ports';
import { InMemoryIdentityRepository } from '@zuz/api/auth/repository';
import { sha256Url } from '@zuz/api/crypto/hash';
import { NoticeGate } from '@zuz/api/notify/gate';
import { PostgresPreferenceStore } from '@zuz/api/notify/preferences';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { EsimUsagePoller } from './usage.ts';

let db: TestDatabase;
let esim: EsimSimulator;
let notify: NotifySimulator;
let poller: EsimUsagePoller;
let clock: AdvanceableClock;
const member = uuidv7();
const identity = new InMemoryIdentityRepository();
const device = (partyId: string, pushToken: string, deviceId = 'd1') => identity.upsertDevice({ partyId, deviceId, firstSeenAt: clock.now().toISOString(), lastSeenAt: clock.now().toISOString(), pushToken });
const gateOf = (port: NotifyPort) => new NoticeGate({ db, identity, port, optOuts: { isOptedOut: async () => false }, clock: () => new Date(0) });
const pollerOf = (port: NotifyPort, market: Market = 'IL', provider: () => EsimSimulator = () => esim) => new EsimUsagePoller(db, provider, gateOf(port), market);

async function fulfilledOrder(market: 'IL' | 'US' = 'IL', owner: string = member): Promise<{ orderId: string; iccid: string }> {
  const o = await esim.order('IL-5GB-30D', `o-${uuidv7()}`);
  const orderId = uuidv7();
  await db.query(`insert into addons.addon_order (id, idempotency_key, member_party_id, sku, kind, provider, state, cost_minor, price_minor, list_price_minor, currency, fulfilment, market) values ($1, $2, $3, 'esim:simulator:IL-5GB-30D', 'esim', 'simulator', 'fulfilled', 950, 1199, 1199, 'USD', $4, $5)`, [orderId, `k-${orderId}`, owner, JSON.stringify({ iccid: o.iccid, installUrl: o.installUrl }), market]);
  return { orderId, iccid: o.iccid };
}

beforeAll(async () => {
  db = await createTestDatabase();
  clock = fixedClock('2026-11-01T09:00:00Z') as AdvanceableClock;
  esim = new EsimSimulator(() => clock.now());
  notify = new NotifySimulator();
  poller = pollerOf(notify);
  await device(member, 'ExponentPushToken[member]');
  await db.query(`insert into addons.catalogue_item (sku, kind, provider, vendor_sku, title, cost_minor, price_minor, currency, synced_at) values ('esim:simulator:IL-5GB-30D', 'esim', 'simulator', 'IL-5GB-30D', 'IL 5 GB', 950, 1199, 'USD', now())`);
}, 60_000);
afterAll(async () => db.close());

describe('eSIM usage polling (REQ-ESIM-003)', () => {
  it('usage at 81% sends exactly one low-data push, even across repeated polls', async () => {
    const { iccid } = await fulfilledOrder();
    esim.setUsage(iccid, Math.round(5 * 1024 * 0.81));
    const r1 = await poller.poll(clock.now());
    expect(r1).toMatchObject({ polled: 1, lowData: 1, expiring: 0, errors: 0 });
    const r2 = await poller.poll(clock.now());
    expect(r2.lowData).toBe(0);
    const pushes = notify.sent.filter((n) => n.template === 'esim.low_data');
    expect(pushes.length).toBe(1);
    expect(pushes[0]).toMatchObject({ channel: 'push', to: 'ExponentPushToken[member]', data: expect.objectContaining({ leftPct: '19', iccidLast4: iccid.slice(-4) }) });
  });

  it('usage at 79% sends nothing; the record keeps the latest usage', async () => {
    const { iccid, orderId } = await fulfilledOrder();
    esim.setUsage(iccid, Math.round(5 * 1024 * 0.79));
    const before = notify.sent.length;
    await poller.poll(clock.now());
    expect(notify.sent.length).toBe(before);
    const f = await db.query<{ fulfilment: { leftPct: number; usedMb: number } }>('select fulfilment from addons.addon_order where id = $1', [orderId]);
    expect(f.rows[0]!.fulfilment).toMatchObject({ leftPct: 20 }); // 20% left is not under 20%
  });

  it('three days before expiry sends one expiry push; after expiry nothing more', async () => {
    const { iccid } = await fulfilledOrder();
    const before = notify.sent.filter((n) => n.template === 'esim.expiring').length;
    clock.advance(27 * 86_400_000 + 3_600_000); // 2.96 days left
    await poller.poll(clock.now());
    await poller.poll(clock.now());
    expect(notify.sent.filter((n) => n.template === 'esim.expiring' && n.data['iccidLast4'] === iccid.slice(-4)).length).toBe(1);
    expect(notify.sent.filter((n) => n.template === 'esim.expiring').length).toBe(before + 3); // the two earlier eSIMs are expiring too
    clock.advance(4 * 86_400_000);
    const r = await poller.poll(clock.now());
    expect(r.expiring).toBe(0);
  });

  it('a provider error is counted and never notifies the member', async () => {
    const broken = pollerOf(notify, 'IL', () => ({ ...esim, getUsage: async () => { throw new Error('vendor 503'); } }) as unknown as EsimSimulator);
    const before = notify.sent.length;
    const r = await broken.poll(new Date('2026-11-01T09:00:00Z'));
    expect(r.errors).toBeGreaterThan(0);
    expect(notify.sent.length).toBe(before);
  });

  it('each market polls only its own orders, through its own provider (T-0028)', async () => {
    const at = new Date('2026-11-01T09:00:00Z');
    const ilBefore = (await poller.poll(at)).polled;
    await fulfilledOrder('US');
    expect((await poller.poll(at)).polled).toBe(ilBefore);
    const asked: string[] = [];
    const usEsim = { getUsage: async (iccid: string) => (asked.push(iccid), esim.getUsage(iccid)) } as unknown as EsimSimulator;
    const us = await pollerOf(notify, 'US', () => usEsim).poll(at);
    expect(us.polled).toBe(1);
    expect(asked).toHaveLength(1);
  });
});

describe('T-1845: eSIM pushes are in the member\'s language (REQ-NOT-001)', () => {
  const chose = (partyId: string, language: 'en' | 'he') => new PostgresPreferenceStore(db).set(partyId, { language }, new Date());
  async function consented(partyId: string, locale: 'en' | 'he') {
    await db.query(`insert into legal.document_version (doc_key, version, title_en, title_he, body_en, body_he, hash, material, published_by, effective_at, published_at) values ('terms', 1, 'T', 'T', 'b', 'b', 'h', true, $1, $2, $2) on conflict do nothing`, [uuidv7(), new Date('2026-10-01T00:00:00Z')]);
    await db.query(`insert into legal.consent (id, party_id, doc_key, version, hash, device_id, ip, locale, accepted_at) values ($1, $2, 'terms', 1, 'h', 'd1', null, $3, $4)`, [uuidv7(), partyId, locale, new Date('2026-10-02T00:00:00Z')]);
  }
  async function pushed(prepare: (partyId: string) => Promise<unknown>) {
    const owner = uuidv7();
    const token = `ExponentPushToken[${owner}]`;
    await device(owner, token);
    await prepare(owner);
    const { iccid } = await fulfilledOrder('IL', owner);
    esim.setUsage(iccid, Math.round(5 * 1024 * 0.81));
    await pollerOf(notify).poll(clock.now());
    return notify.sent.filter((n) => n.to === token && n.template === 'esim.low_data').map((n) => n.locale);
  }

  it('a member who chose Hebrew gets Hebrew', async () => {
    expect(await pushed((id) => chose(id, 'he'))).toEqual(['he']);
  });

  it('a member with a Hebrew consent and no choice gets Hebrew', async () => {
    expect(await pushed((id) => consented(id, 'he'))).toEqual(['he']);
  });

  it('a member with neither gets English', async () => {
    expect(await pushed(async () => undefined)).toEqual(['en']);
  });
});

describe('T-1854: eSIM notices go through the gate (REQ-NOT-001, REQ-ESIM-003)', () => {
  const at = (iso: string) => new Date(iso);
  const THREE = at('2026-11-02T01:00:00Z'); // 03:00 in Israel
  const hours = (n: number) => new Date(THREE.getTime() + n * 3_600_000);

  /** Answers as told and, as an adapter does, keeps what it answered under a key and forgets what it threw. */
  class Port implements NotifyPort {
    readonly told: (Notification & { key: string })[] = [];
    asked = 0;
    answer: () => Partial<Delivery> | Error = () => ({ status: 'sent' });
    private readonly kept = new IdempotencyStore<Delivery>();
    send(n: Notification, key: string): Promise<Delivery> {
      return this.kept.run(key, async () => {
        this.asked += 1;
        const a = this.answer();
        if (a instanceof Error) throw a;
        if (a.status !== 'failed') this.told.push({ ...n, key });
        return { messageId: `m${this.asked}`, channel: n.channel, status: 'sent', ...a };
      });
    }
    getDelivery = () => Promise.reject(new Error('not used'));
  }
  const marks = async (orderId: string) => (await db.query<{ reason: string }>('select reason from addons.addon_order_event where order_id = $1 order by reason', [orderId])).rows.map((r) => r.reason);
  /** One member with one eSIM at 81%, the only one that is polled. */
  async function low(o: { device?: boolean; usedPct?: number } = {}) {
    await db.query(`update addons.addon_order set state = 'refunded' where state = 'fulfilled'`);
    const owner = uuidv7();
    if (o.device !== false) await device(owner, `ExponentPushToken[${owner}]`);
    const { orderId, iccid } = await fulfilledOrder('IL', owner);
    esim.setUsage(iccid, Math.round(5 * 1024 * (o.usedPct ?? 81) / 100));
    return { owner, orderId, iccid };
  }

  it('low data at 03:00 is told at once, once', async () => {
    const { owner, orderId } = await low();
    const port = new Port();
    expect(await pollerOf(port).poll(THREE)).toMatchObject({ polled: 1, lowData: 1, errors: 0 });
    expect(port.told).toMatchObject([{ channel: 'push', to: `ExponentPushToken[${owner}]`, template: 'esim.low_data', category: 'service', key: `esim:${orderId}:low_data:d1:${sha256Url(`ExponentPushToken[${owner}]`).slice(0, 16)}` }]);
    expect(await marks(orderId)).toEqual(['notify:low_data']);
    expect(await pollerOf(port).poll(hours(1))).toMatchObject({ lowData: 0 });
    expect(port.asked).toBe(1);
  });

  it.each([
    ['an error', () => new NotifyError('PROVIDER_UNAVAILABLE', 'down')],
    ['a failure the adapter remembers', () => ({ status: 'failed', failureCode: 'RATE_LIMITED' }) as const],
  ])('a gate failure is tried again at the next poll and told once: %s', async (_what, failure) => {
    const { orderId } = await low();
    const port = new Port();
    const p = pollerOf(port);
    port.answer = failure;
    for (const n of [0, 1]) {
      expect(await p.poll(hours(n))).toMatchObject({ lowData: 0, errors: 1 });
      expect(await marks(orderId)).toEqual([]);
    }
    port.answer = () => ({ status: 'sent' });
    expect(await p.poll(hours(2))).toMatchObject({ lowData: 1, errors: 0 });
    expect(await p.poll(hours(3))).toMatchObject({ lowData: 0, errors: 0 });
    expect(port.asked).toBe(3);
    expect(port.told).toHaveLength(1);
  });

  it('repeated polls tell once, also when the mark was not written after the push', async () => {
    const { orderId } = await low();
    const port = new Port();
    const p = pollerOf(port);
    await p.poll(THREE);
    await db.query('delete from addons.addon_order_event where order_id = $1', [orderId]);
    await p.poll(hours(1));
    await p.poll(hours(2));
    expect(port.told).toHaveLength(1);
    expect(await marks(orderId)).toEqual(['notify:low_data']);
  });

  it('a low-data notice that fails does not hold back the one about the end of the plan', async () => {
    const { orderId } = await low();
    const port = new Port();
    const { expiresAt } = await esim.getUsage((await db.query<{ iccid: string }>(`select fulfilment->>'iccid' as iccid from addons.addon_order where id = $1`, [orderId])).rows[0]!.iccid);
    const nearEnd = new Date(Date.parse(expiresAt) - 2 * 86_400_000);
    port.answer = () => (port.asked === 1 ? new NotifyError('PROVIDER_UNAVAILABLE', 'down') : { status: 'sent' });
    expect(await pollerOf(port).poll(nearEnd)).toMatchObject({ lowData: 0, expiring: 1, errors: 1 });
    expect(await marks(orderId)).toEqual(['notify:expiring']);
  });

  it('a member who turned service messages off is not told', async () => {
    const { owner, orderId } = await low();
    await new PostgresPreferenceStore(db).set(owner, { optOut: ['service'] }, THREE);
    const port = new Port();
    expect(await pollerOf(port).poll(THREE)).toMatchObject({ lowData: 0, errors: 0 });
    expect(port.asked).toBe(0);
    expect(await marks(orderId)).toEqual(['notify:low_data']);
  });

  it('a member with no device is not tried every hour', async () => {
    const { owner, orderId } = await low({ device: false });
    const port = new Port();
    expect(await pollerOf(port).poll(THREE)).toMatchObject({ lowData: 0, errors: 0 });
    expect(await marks(orderId)).toEqual(['notify:low_data']);
    await device(owner, `ExponentPushToken[${owner}]`);
    expect(await pollerOf(port).poll(hours(1))).toMatchObject({ lowData: 0 });
    expect(port.asked).toBe(0);
  });
});

describe('a data plan used past its end (REQ-ESIM-003, T-2173)', () => {
  it('more used than bought is 0 percent left, in the record and in the notice (T-2173)', async () => {
    const owner = uuidv7();
    await device(owner, `ExponentPushToken[${owner}]`);
    const { iccid, orderId } = await fulfilledOrder('IL', owner);
    esim.setUsage(iccid, 6 * 1024);
    await poller.poll(clock.now());
    const f = await db.query<{ fulfilment: { leftPct: number } }>('select fulfilment from addons.addon_order where id = $1', [orderId]);
    expect(f.rows[0]!.fulfilment.leftPct).toBe(0);
    expect(notify.sent.filter((n) => n.to === `ExponentPushToken[${owner}]`)).toMatchObject([{ template: 'esim.low_data', data: { leftPct: '0', iccidLast4: iccid.slice(-4) } }]);
  });
});
