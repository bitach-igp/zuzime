// T-0303: dunning, pause/resume, and the 10-month term. Driven by BillingPort webhooks
// (invoice.payment_failed / invoice.paid) with retries at days 3, 5, 7 then pause; resume after a
// successful payment; the term ends after 10 monthly invoices (cancel at period end).
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { BillingError, BillingSimulator, NotifyError, NotifySimulator, type BillingEvent, type NotifyPort } from '@zuz/ports';
import { InMemoryIdentityRepository } from '@zuz/api/auth/repository';
import { sha256Url } from '@zuz/api/crypto/hash';
import { MAX_TRIES, NoticeGate } from '@zuz/api/notify/gate';
import { MembershipService } from '@zuz/api/billing/memberships';
import { PlanService } from '@zuz/api/billing/plans';
import { PostgresPreferenceStore } from '@zuz/api/notify/preferences';
import { InboundEventStore } from '@zuz/api/webhooks/store';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { DUNNING_SCHEDULE_DAYS, DunningService, termEnd } from './dunning.ts';

let db: TestDatabase;
let plans: PlanService;
let memberships: MembershipService;
let billing: BillingSimulator;
let notify: NotifySimulator;
let dunning: DunningService;
const t0 = new Date('2026-11-01T10:00:00Z');
const identity = new InMemoryIdentityRepository();
const tokenOf = (partyId: string) => `ExponentPushToken[${partyId}]`;
const device = (partyId: string) => identity.upsertDevice({ partyId, deviceId: 'd1', firstSeenAt: t0.toISOString(), lastSeenAt: t0.toISOString(), pushToken: tokenOf(partyId) });
const dunningOn = (port: NotifyPort) => new DunningService(db, memberships, billing, new NoticeGate({ db, identity, port, optOuts: { isOptedOut: async () => false }, clock: () => new Date(0) }));

beforeAll(async () => {
  db = await createTestDatabase();
  plans = new PlanService(db);
  billing = new BillingSimulator();
  notify = new NotifySimulator();
  memberships = new MembershipService(db, plans, billing);
  dunning = dunningOn(notify);
  await plans.ensurePlan('club', 'Club');
  await plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: {}, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
}, 60_000);
afterAll(async () => db.close());

async function activeMembership(o: { device?: boolean } = {}) {
  const m = await memberships.create({ idempotencyKey: `m-${uuidv7()}`, memberPartyId: uuidv7(), funderPartyId: uuidv7(), funderEmail: 'funder@example.com', planCode: 'club' }, t0);
  if (o.device !== false) await device(m.funderPartyId);
  const sub = (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'membership' and entity_id = $1`, [m.id])).rows[0]!.external_id;
  return { m, sub };
}

const failed = (sub: string, attempt: number) => billing.webhookFor(sub, 'invoice.payment_failed', attempt);
const paid = (sub: string) => billing.webhookFor(sub, 'invoice.paid');

describe('dunning', () => {
  it('first failure: membership past_due, funder told, next retry scheduled at +3 days', async () => {
    const { m, sub } = await activeMembership();
    const hook = failed(sub, 1);
    const r = await dunning.onBillingEvent(await billing.parseWebhook(hook.headers, hook.rawBody), t0);
    expect(r).toMatchObject({ membershipId: m.id, status: 'past_due', attempt: 1, nextRetryAt: new Date(t0.getTime() + DUNNING_SCHEDULE_DAYS[0]! * 86_400_000).toISOString() });
    expect((await memberships.get(m.id))!.status).toBe('past_due');
    expect(notify.sent.at(-1)).toMatchObject({ channel: 'push', template: 'billing.payment_failed', category: 'money', data: expect.objectContaining({ attempt: '1', retryDays: '3' }) });
  });

  it('after the third failure the membership is paused at the vendor and the funder told how to resume', async () => {
    const { m, sub } = await activeMembership();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const hook = failed(sub, attempt);
      await dunning.onBillingEvent(await billing.parseWebhook(hook.headers, hook.rawBody), new Date(t0.getTime() + attempt * 86_400_000));
    }
    expect((await memberships.get(m.id))!.status).toBe('paused');
    expect((await billing.get(sub)).status).toBe('paused');
    expect(notify.sent.at(-1)).toMatchObject({ template: 'billing.paused' });
  });

  it('a successful invoice resumes a paused membership and resets the dunning counter', async () => {
    const { m, sub } = await activeMembership();
    for (let attempt = 1; attempt <= 3; attempt++) {
      const hook = failed(sub, attempt);
      await dunning.onBillingEvent(await billing.parseWebhook(hook.headers, hook.rawBody), t0);
    }
    const hook = paid(sub);
    const r = await dunning.onBillingEvent(await billing.parseWebhook(hook.headers, hook.rawBody), t0);
    expect(r.status).toBe('active');
    const after = await memberships.get(m.id);
    expect(after!.status).toBe('active');
    expect(after!.dunningAttempts).toBe(0);
    expect((await billing.get(sub)).status).toBe('active');
  });

  it('a manual pause and resume by the funder go through the vendor and keep entitlements consistent', async () => {
    const { m, sub } = await activeMembership();
    expect((await dunning.pause(m.id, 'funder request', t0)).status).toBe('paused');
    expect((await billing.get(sub)).status).toBe('paused');
    expect((await dunning.resume(m.id, t0)).status).toBe('active');
    await expect(dunning.resume(m.id, t0)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('the 10-month term ends with a cancel at period end after the 10th paid invoice', async () => {
    const { m, sub } = await activeMembership();
    for (let i = 1; i <= 9; i++) {
      const hook = paid(sub);
      await dunning.onBillingEvent(await billing.parseWebhook(hook.headers, hook.rawBody), t0);
    }
    expect((await billing.get(sub)).cancelAt).toBeUndefined();
    const hook = paid(sub);
    const r = await dunning.onBillingEvent(await billing.parseWebhook(hook.headers, hook.rawBody), t0);
    expect(r.paidInvoices).toBe(10);
    expect((await billing.get(sub)).cancelAt).toBeTruthy();
    expect(termEnd(m.createdAt, 10)).toBe('2027-09-01T10:00:00.000Z');
    expect(notify.sent.at(-1)).toMatchObject({ template: 'billing.term_complete' });
  });

  it('is idempotent per event id: the same failed-invoice webhook twice counts one attempt', async () => {
    const { m, sub } = await activeMembership();
    const hook = failed(sub, 1);
    const e = await billing.parseWebhook(hook.headers, hook.rawBody);
    await dunning.onBillingEvent(e, t0);
    await dunning.onBillingEvent(e, t0);
    expect((await memberships.get(m.id))!.dunningAttempts).toBe(1);
  });

  it('its dedupe markers are processed records: never a pending webhook, never webhook lag', async () => {
    const { sub } = await activeMembership();
    const hook = failed(sub, 1);
    await dunning.onBillingEvent(await billing.parseWebhook(hook.headers, hook.rawBody), t0);
    const store = new InboundEventStore(db, 'IL');
    expect(await store.pending(100, 'stripe')).toEqual([]);
    expect(await store.lagMs(new Date(t0.getTime() + 3_600_000))).toBe(0);
  });

  it('a replayed event id leaves one marker and one attempt', async () => {
    const { m, sub } = await activeMembership();
    const hook = failed(sub, 1);
    const e = await billing.parseWebhook(hook.headers, hook.rawBody);
    await dunning.onBillingEvent(e, t0);
    const sent = notify.sent.length;
    await dunning.onBillingEvent(e, t0);
    expect((await memberships.get(m.id))!.dunningAttempts).toBe(1);
    expect(notify.sent.length).toBe(sent);
    expect((await db.query(`select 1 from ops.inbound_event where event_id = $1`, [`dunning:${e.eventId}`])).rowCount).toBe(1);
    expect(await new InboundEventStore(db, 'IL').pending(100, 'stripe')).toEqual([]);
  });

  it('notices go to the device of the funder, not a placeholder address; no device means no send, and the event is applied', async () => {
    const { m, sub } = await activeMembership();
    const hook = failed(sub, 1);
    await dunning.onBillingEvent(await billing.parseWebhook(hook.headers, hook.rawBody), t0);
    expect(notify.sent.at(-1)).toMatchObject({ channel: 'push', to: tokenOf(m.funderPartyId), template: 'billing.payment_failed' });
    const none = await activeMembership({ device: false });
    const sent = notify.sent.length;
    const h2 = failed(none.sub, 1);
    expect(await dunning.onBillingEvent(await billing.parseWebhook(h2.headers, h2.rawBody), t0)).toMatchObject({ status: 'past_due', attempt: 1 });
    expect(notify.sent).toHaveLength(sent);
    expect(readFileSync(new URL('./dunning.ts', import.meta.url), 'utf8')).not.toContain('members.zuz.example');
  });

  it('the third failure pauses the vendor with key dunning-pause:{id}:{eventId}', async () => {
    const { m, sub } = await activeMembership();
    const pause = vi.spyOn(billing, 'pause');
    let third = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const hook = failed(sub, attempt);
      const e = await billing.parseWebhook(hook.headers, hook.rawBody);
      third = e.eventId;
      await dunning.onBillingEvent(e, t0);
    }
    expect(pause).toHaveBeenCalledWith(sub, `dunning-pause:${m.id}:${third}`);
    pause.mockRestore();
  });
});

describe('T-1845: billing notices are in the funder\'s language (REQ-NOT-001)', () => {
  const chose = (partyId: string, language: 'en' | 'he') => new PostgresPreferenceStore(db).set(partyId, { language }, new Date());
  async function consented(partyId: string, locale: 'en' | 'he') {
    await db.query(`insert into legal.document_version (doc_key, version, title_en, title_he, body_en, body_he, hash, material, published_by, effective_at, published_at) values ('terms', 1, 'T', 'T', 'b', 'b', 'h', true, $1, $2, $2) on conflict do nothing`, [uuidv7(), new Date('2026-10-01T00:00:00Z')]);
    await db.query(`insert into legal.consent (id, party_id, doc_key, version, hash, device_id, ip, locale, accepted_at) values ($1, $2, 'terms', 1, 'h', 'd1', null, $3, $4)`, [uuidv7(), partyId, locale, new Date('2026-10-02T00:00:00Z')]);
  }
  async function told(prepare: (m: { funderPartyId: string; memberPartyId: string }) => Promise<unknown>) {
    const { m, sub } = await activeMembership();
    await prepare(m);
    const hook = failed(sub, 1);
    await dunning.onBillingEvent(await billing.parseWebhook(hook.headers, hook.rawBody), t0);
    return notify.sent.filter((n) => n.to === tokenOf(m.funderPartyId)).map((n) => n.locale);
  }

  it('a member who chose Hebrew gets Hebrew', async () => {
    expect(await told((m) => chose(m.funderPartyId, 'he'))).toEqual(['he']);
  });

  it('a member with a Hebrew consent and no choice gets Hebrew', async () => {
    expect(await told((m) => consented(m.funderPartyId, 'he'))).toEqual(['he']);
  });

  it('a member with neither gets English', async () => {
    expect(await told(async () => undefined)).toEqual(['en']);
  });

  it('the funder\'s language is used, not the member\'s', async () => {
    expect(await told((m) => chose(m.memberPartyId, 'he'))).toEqual(['en']);
    expect(await told(async (m) => { await chose(m.memberPartyId, 'en'); await chose(m.funderPartyId, 'he'); })).toEqual(['he']);
  });
});

describe('T-1854: billing notices go through the gate (REQ-NOT-001)', () => {
  const NIGHT = new Date('2026-11-02T00:00:00Z'); // 02:00 in Israel
  const failure = async (sub: string, attempt = 1) => {
    const hook = failed(sub, attempt);
    return billing.parseWebhook(hook.headers, hook.rawBody);
  };
  const toldTo = (partyId: string) => notify.sent.filter((n) => n.to === tokenOf(partyId));

  it('the funder is told in their language, by push at any hour', async () => {
    const { m, sub } = await activeMembership();
    await new PostgresPreferenceStore(db).set(m.funderPartyId, { language: 'he' }, t0);
    await dunning.onBillingEvent(await failure(sub), NIGHT);
    expect(toldTo(m.funderPartyId)).toMatchObject([{ channel: 'push', locale: 'he', template: 'billing.payment_failed', category: 'money', data: { membershipId: m.id, attempt: '1', retryDays: '3' } }]);
  });

  it('a repeated billing event tells once', async () => {
    const { m, sub } = await activeMembership();
    const e = await failure(sub);
    // The first run stops after the notice: nothing is recorded, and the event is applied again.
    const stop = vi.spyOn(memberships, 'setStatus').mockRejectedValueOnce(new Error('database unavailable'));
    await expect(dunning.onBillingEvent(e, t0)).rejects.toThrow('database unavailable');
    stop.mockRestore();
    for (let i = 0; i < 2; i += 1) await dunning.onBillingEvent(e, t0);
    expect(toldTo(m.funderPartyId)).toHaveLength(1);
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 1 });
  });

  it('a funder who turned money messages off is not told, and the event is applied', async () => {
    const { m, sub } = await activeMembership();
    await new PostgresPreferenceStore(db).set(m.funderPartyId, { optOut: ['money'] }, t0);
    expect(await dunning.onBillingEvent(await failure(sub), t0)).toMatchObject({ status: 'past_due', attempt: 1 });
    expect(toldTo(m.funderPartyId)).toEqual([]);
  });

  it('a push the provider did not take is asked for again with its event, under a key of its own', async () => {
    const { m, sub } = await activeMembership();
    const keys: string[] = [];
    const port: NotifyPort = {
      send: async (n, key) => {
        keys.push(key);
        return { messageId: key, channel: n.channel, ...(keys.length < 3 ? { status: 'failed', failureCode: 'RATE_LIMITED' } : { status: 'sent' }) };
      },
      getDelivery: () => Promise.reject(new Error('not used')),
    };
    const service = dunningOn(port);
    const e = await failure(sub);
    for (let i = 0; i < 2; i += 1) await expect(service.onBillingEvent(e, t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await memberships.get(m.id))!.status).toBe('active');
    await service.onBillingEvent(e, t0);
    const key = `billing.payment_failed:${m.id}:${e.eventId}`;
    const at = `d1:${sha256Url(tokenOf(m.funderPartyId)).slice(0, 16)}`;
    expect(keys).toEqual([`${key}:${at}`, `${key}:r1:${at}`, `${key}:r2:${at}`]);
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 1 });
  });

  it('an event that is applied again after a second try took its push tells once', async () => {
    const { m, sub } = await activeMembership();
    const real = new NotifySimulator();
    let down = true;
    const service = dunningOn({
      send: async (n, key) => {
        if (down) throw new NotifyError('PROVIDER_UNAVAILABLE', 'down');
        return real.send(n, key);
      },
      getDelivery: (id) => real.getDelivery(id),
    });
    const e = await failure(sub);
    await expect(service.onBillingEvent(e, t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    down = false;
    const stop = vi.spyOn(memberships, 'setStatus').mockRejectedValueOnce(new Error('database unavailable'));
    await expect(service.onBillingEvent(e, t0)).rejects.toThrow('database unavailable');
    stop.mockRestore();
    await service.onBillingEvent(e, t0);
    expect(real.sent).toHaveLength(1);
    expect((await memberships.get(m.id))!.dunningAttempts).toBe(1);
  });

  it('an error that is not the provider\'s leaves the event pending, however often it comes', async () => {
    const { m, sub } = await activeMembership();
    const service = new DunningService(db, memberships, billing, { send: () => Promise.reject(new Error('database unavailable')) });
    const e = await failure(sub);
    for (let i = 0; i <= MAX_TRIES; i += 1) await expect(service.onBillingEvent(e, t0)).rejects.toThrow('database unavailable');
    expect(await memberships.get(m.id)).toMatchObject({ status: 'active', dunningAttempts: 0 });
  });

  it('a pause and a resume by hand stand when the push is not taken', async () => {
    const { m, sub } = await activeMembership();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const service = dunningOn({ send: () => Promise.reject(new NotifyError('PROVIDER_UNAVAILABLE', 'down')), getDelivery: () => Promise.reject(new Error('not used')) });
    expect((await service.pause(m.id, 'funder request', t0)).status).toBe('paused');
    expect((await service.resume(m.id, t0)).status).toBe('active');
    expect((await billing.get(sub)).status).toBe('active');
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('a push provider that stays down does not keep a billing event from being applied', async () => {
    const { m, sub } = await activeMembership();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let asked = 0;
    const service = dunningOn({
      send: async (n) => {
        asked += 1;
        throw new NotifyError('PROVIDER_UNAVAILABLE', `down for ${n.to}`);
      },
      getDelivery: () => Promise.reject(new Error('not used')),
    });
    const e = await failure(sub);
    for (let i = 1; i < MAX_TRIES; i += 1) await expect(service.onBillingEvent(e, t0)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await service.onBillingEvent(e, t0)).toMatchObject({ status: 'past_due', attempt: 1 });
    expect(asked).toBe(MAX_TRIES);
    // One line, with the template and nothing of the member.
    expect(warn.mock.calls).toEqual([[JSON.stringify({ level: 'warn', event: 'notice_not_sent', template: 'billing.payment_failed' })]]);
    warn.mockRestore();
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 1 });
  });
});

describe('T-2160: a paid invoice takes no further failure (REQ-BIL-002, REQ-BIL-003)', () => {
  const parse = (hook: { headers: Record<string, string>; rawBody: string }) => billing.parseWebhook(hook.headers, hook.rawBody);

  it('the three failures that pause, with a payment between each pair, do not pause; a repeat of each event changes nothing', async () => {
    const { m, sub } = await activeMembership();
    const pause = vi.spyOn(billing, 'pause');
    const events = [];
    for (const make of [failed, paid, failed, paid, failed] as const) {
      const e = await parse(make(sub, 1));
      events.push(e);
      await dunning.onBillingEvent(e, t0);
    }
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 1 });
    const told = notify.sent.length;
    for (const e of events) await dunning.onBillingEvent(e, t0);
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 1 });
    expect(notify.sent).toHaveLength(told);
    expect(pause).not.toHaveBeenCalled();
    pause.mockRestore();
  });

  it('a failure of a paid invoice under a new event id is recorded and changes nothing, also where it would be the third', async () => {
    const { m, sub } = await activeMembership();
    const first = await parse(failed(sub, 1));
    await dunning.onBillingEvent(first, t0);
    await dunning.onBillingEvent(await parse(paid(sub)), t0);
    // The next invoice fails twice.
    for (let attempt = 1; attempt <= 2; attempt += 1) await dunning.onBillingEvent(await parse(failed(sub, attempt)), t0);
    const told = notify.sent.length;
    const pause = vi.spyOn(billing, 'pause');
    if (first.type !== 'invoice.payment_failed') throw new Error('expected a failure');
    const late = { ...first, eventId: `evt_late_${m.id}`, attempt: 3 };
    expect(await dunning.onBillingEvent(late, t0)).toMatchObject({ status: 'past_due', attempt: 2 });
    expect(pause).not.toHaveBeenCalled();
    pause.mockRestore();
    expect(notify.sent).toHaveLength(told);
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 2 });
    expect((await db.query(`select 1 from ops.inbound_event where event_id = $1`, [`dunning:${late.eventId}`])).rowCount).toBe(1);
  });

  it('a payment of an active membership\'s invoice is kept too: a failure of it that comes later leaves the membership active', async () => {
    const { m, sub } = await activeMembership();
    const e = await parse(paid(sub));
    await dunning.onBillingEvent(e, t0);
    if (e.type !== 'invoice.paid') throw new Error('expected a payment');
    expect(e.invoiceId).toBeDefined();
    await dunning.onBillingEvent({ type: 'invoice.payment_failed', eventId: `evt_after_${m.id}`, subscriptionId: sub, attempt: 1, invoiceId: e.invoiceId! }, t0);
    expect(await memberships.get(m.id)).toMatchObject({ status: 'active', dunningAttempts: 0 });
  });
});

describe('T-2160: a call the provider has no more to do for is done (REQ-BIL-002)', () => {
  const parse = (hook: { headers: Record<string, string>; rawBody: string }) => billing.parseWebhook(hook.headers, hook.rawBody);
  const refusal = () => new BillingError('INVALID_STATE', 'refused');

  it('the tenth payment of a subscription ended at the provider is applied', async () => {
    const { m, sub } = await activeMembership();
    for (let i = 1; i <= 9; i++) await dunning.onBillingEvent(await parse(paid(sub)), t0);
    await billing.cancel(sub, 'now', `ended-${m.id}`);
    expect(await dunning.onBillingEvent(await parse(paid(sub)), t0)).toMatchObject({ paidInvoices: 10 });
  });

  it('a refused pause of a subscription that is still collecting leaves the event to be applied again', async () => {
    const { m, sub } = await activeMembership();
    for (let attempt = 1; attempt <= 2; attempt++) await dunning.onBillingEvent(await parse(failed(sub, attempt)), t0);
    const pause = vi.spyOn(billing, 'pause').mockRejectedValueOnce(refusal());
    await expect(dunning.onBillingEvent(await parse(failed(sub, 3)), t0)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    pause.mockRestore();
    expect(await memberships.get(m.id)).toMatchObject({ status: 'past_due', dunningAttempts: 2 });
  });

  it('a refused resume of a subscription that is still paused, and a refused term end of one that goes on, leave the event to be applied again', async () => {
    const { m, sub } = await activeMembership();
    for (let attempt = 1; attempt <= 3; attempt++) await dunning.onBillingEvent(await parse(failed(sub, attempt)), t0);
    const resume = vi.spyOn(billing, 'resume').mockRejectedValueOnce(refusal());
    await expect(dunning.onBillingEvent(await parse(paid(sub)), t0)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    resume.mockRestore();
    expect((await memberships.get(m.id))!.status).toBe('paused');
    const other = await activeMembership();
    for (let i = 1; i <= 9; i++) await dunning.onBillingEvent(await parse(paid(other.sub)), t0);
    const cancel = vi.spyOn(billing, 'cancel').mockRejectedValueOnce(refusal());
    await expect(dunning.onBillingEvent(await parse(paid(other.sub)), t0)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    cancel.mockRestore();
  });
});

/** A failed or paid event of a named invoice; `at` is the provider's time, in seconds from t0. Either may be left out. */
const invoiceEvent = (type: 'invoice.paid' | 'invoice.payment_failed', sub: string, eventId: string, invoiceId?: string, at?: number): BillingEvent => {
  const base = { eventId, subscriptionId: sub, ...(invoiceId === undefined ? {} : { invoiceId }), ...(at === undefined ? {} : { occurredAt: new Date(t0.getTime() + at * 1000).toISOString() }) };
  return type === 'invoice.paid' ? { ...base, type, amount: money(4_900n, 'USD') } : { ...base, type, attempt: 1 };
};

describe('T-2220: a paid invoice counts once (REQ-BIL-002, REQ-BIL-003)', () => {
  const counted = async (membershipId: string) =>
    (await db.query<{ n: number }>(`select count(*)::int as n from billing.entitlement_consumption where membership_id = $1 and key = 'invoice.paid'`, [membershipId])).rows[0]!.n;

  it('TST-BIL-002 one invoice paid under two event ids, in either order and each repeated, is one count', async () => {
    for (const order of [['a', 'b', 'a', 'b'], ['b', 'a', 'b', 'a']]) {
      const { m, sub } = await activeMembership();
      for (const which of order) {
        const r = await dunning.onBillingEvent(invoiceEvent('invoice.paid', sub, `evt_${m.id}_${which}`, `in_${m.id}`, 0), t0);
        expect(r.paidInvoices).toBe(1);
      }
      expect(await counted(m.id)).toBe(1);
    }
  });

  it('TST-BIL-002 a further event of a paid invoice is recorded and changes nothing: no restore, no call to the provider, no notice', async () => {
    const { m, sub } = await activeMembership();
    await dunning.onBillingEvent(invoiceEvent('invoice.paid', sub, `evt_${m.id}_paid`, `in_${m.id}_a`), t0);
    for (const n of [1, 2, 3]) await dunning.onBillingEvent(invoiceEvent('invoice.payment_failed', sub, `evt_${m.id}_f${n}`, `in_${m.id}_b`), t0);
    const told = notify.sent.length;
    const resume = vi.spyOn(billing, 'resume');
    await dunning.onBillingEvent(invoiceEvent('invoice.paid', sub, `evt_${m.id}_succeeded`, `in_${m.id}_a`), t0);
    expect(resume).not.toHaveBeenCalled();
    resume.mockRestore();
    expect(notify.sent).toHaveLength(told);
    expect(await memberships.get(m.id)).toMatchObject({ status: 'paused', dunningAttempts: 3 });
    expect((await db.query(`select 1 from ops.inbound_event where event_id = $1`, [`dunning:evt_${m.id}_succeeded`])).rowCount).toBe(1);
  });

  it('TST-BIL-003 a term of ten ends at the tenth invoice, with one notice, however many events each invoice has', async () => {
    const { m, sub } = await activeMembership();
    const pay = async (i: number) => {
      for (const which of ['paid', 'succeeded']) await dunning.onBillingEvent(invoiceEvent('invoice.paid', sub, `evt_${m.id}_${i}_${which}`, `in_${m.id}_${i}`, i), t0);
    };
    const completions = () => notify.sent.filter((n) => n.template === 'billing.term_complete' && n.to === tokenOf(m.funderPartyId));
    for (let i = 1; i <= 9; i++) await pay(i);
    expect((await billing.get(sub)).cancelAt).toBeUndefined();
    expect(completions()).toHaveLength(0);
    await pay(10);
    expect(await counted(m.id)).toBe(10);
    expect((await billing.get(sub)).cancelAt).toBeTruthy();
    expect(completions()).toHaveLength(1);
  });

  it('an event with no invoice id counts by its own id', async () => {
    const { m, sub } = await activeMembership();
    for (const id of ['one', 'two', 'one']) await dunning.onBillingEvent(invoiceEvent('invoice.paid', sub, `evt_${m.id}_${id}`), t0);
    expect(await counted(m.id)).toBe(2);
  });
});

describe('T-2220: only the payment that settles the last failure restores a membership (REQ-BIL-002)', () => {
  async function scene() {
    const { m, sub } = await activeMembership();
    const apply = (type: 'invoice.paid' | 'invoice.payment_failed', id: string, invoice?: string, at?: number) =>
      dunning.onBillingEvent(invoiceEvent(type, sub, `evt_${m.id}_${id}`, invoice === undefined ? undefined : `in_${m.id}_${invoice}`, at), t0);
    return {
      m,
      sub,
      fail: (id: string, invoice?: string, at?: number) => apply('invoice.payment_failed', id, invoice, at),
      pay: (id: string, invoice?: string, at?: number) => apply('invoice.paid', id, invoice, at),
      state: () => memberships.get(m.id),
    };
  }

  it('TST-BIL-002 A fails, B fails, A is paid: past due with the same count; B is paid: active with the count at 0', async () => {
    const s = await scene();
    await s.fail('f1', 'a', 1);
    await s.fail('f2', 'b', 2);
    expect(await s.pay('p1', 'a', 3)).toMatchObject({ status: 'past_due', attempt: 2, paidInvoices: 1 });
    expect(await s.state()).toMatchObject({ status: 'past_due', dunningAttempts: 2 });
    // Another membership's later failure has no part in this one's.
    const other = await scene();
    await other.fail('f1', 'c', 100);
    await s.pay('p2', 'b', 4);
    expect(await s.state()).toMatchObject({ status: 'active', dunningAttempts: 0 });
  });

  it('TST-BIL-002 with collection paused, the older invoice\'s payment leaves it paused and the last failed one\'s resumes it', async () => {
    const s = await scene();
    await s.fail('f1', 'a', 1);
    await s.fail('f2', 'b', 2);
    await s.fail('f3', 'b', 3);
    const resume = vi.spyOn(billing, 'resume');
    await s.pay('p1', 'a', 4);
    expect(resume).not.toHaveBeenCalled();
    resume.mockRestore();
    expect((await billing.get(s.sub)).status).toBe('paused');
    expect(await s.state()).toMatchObject({ status: 'paused', dunningAttempts: 3 });
    await s.pay('p2', 'b', 5);
    expect((await billing.get(s.sub)).status).toBe('active');
    expect(await s.state()).toMatchObject({ status: 'active', dunningAttempts: 0 });
  });

  it('TST-BIL-002 the payment of a newer invoice restores', async () => {
    const s = await scene();
    await s.fail('f1', 'a', 1);
    await s.pay('p1', 'b', 2);
    expect(await s.state()).toMatchObject({ status: 'active', dunningAttempts: 0 });
  });

  it('TST-BIL-002 an invoice is as old as the first event applied of it, this payment included', async () => {
    const again = await scene();
    await again.fail('f1', 'a', 1);
    await again.fail('f2', 'b', 2);
    await again.fail('f3', 'a', 3);
    await again.pay('p1', 'b', 4);
    expect(await again.state()).toMatchObject({ status: 'active', dunningAttempts: 0 });
    const unseen = await scene();
    await unseen.fail('f1', 'b', 10);
    await unseen.pay('p1', 'a', 5);
    expect(await unseen.state()).toMatchObject({ status: 'past_due', dunningAttempts: 1 });
  });

  it('TST-BIL-002 the payment of the last failed invoice restores, whatever time the provider gives it', async () => {
    const s = await scene();
    await s.fail('f1', 'a', 10);
    await s.pay('p1', 'a', 5);
    expect(await s.state()).toMatchObject({ status: 'active', dunningAttempts: 0 });
  });

  it('a payment or a last failure with no invoice id or no time is applied as any payment', async () => {
    const earlier = async (play: (s: Awaited<ReturnType<typeof scene>>) => Promise<unknown>) => {
      const s = await scene();
      await s.fail('f1', 'a', 1);
      await s.fail('f2', 'b', 10);
      await play(s);
      expect(await s.state()).toMatchObject({ status: 'active', dunningAttempts: 0 });
    };
    // The paid invoice is dated by an earlier failure; the payment itself has no time, or no id.
    await earlier((s) => s.pay('p1', 'a'));
    await earlier((s) => s.pay('p1', undefined, 5));
    // The last failure has no id, or is of an invoice with no time.
    await earlier(async (s) => {
      await s.fail('f3', undefined, 11);
      await s.pay('p1', 'a', 12);
    });
    await earlier(async (s) => {
      await s.fail('f3', 'c');
      await s.pay('p1', 'a', 12);
    });
  });

  it('a third failure of a subscription the provider has paused already tells the funder of the pause', async () => {
    const s = await scene();
    await s.fail('f1', 'a', 1);
    await s.fail('f2', 'a', 2);
    await billing.pause(s.sub, `paused-already-${s.m.id}`);
    await s.fail('f3', 'a', 3);
    expect(notify.sent.filter((n) => n.template === 'billing.paused' && n.to === tokenOf(s.m.funderPartyId))).toHaveLength(1);
  });
});
