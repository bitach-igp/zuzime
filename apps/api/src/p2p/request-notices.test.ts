// T-1752 (REQ-PAY-004): the texts of a payment request, end to end over PGlite and the simulators. One text to the payer when a request
// arrives and one to the requester when it is declined; a paid request is told by the send's own `money.p2p_received`. A requester's
// requests send at most REQUEST_TEXTS_PER_DAY arrival texts in any 24 hours, and one payer gets at most PAYER_TEXTS_PER_DAY in any
// 24 hours from everyone together (T-2130). The answer of a call never depends on a text.
// Creates at once on several connections are in requests.pg.test.ts: PGlite is one connection.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { EumSmsNotifyAdapter } from '@zuz/adapters';
import { money, uuidv7 } from '@zuz/domain';
import { NotifyError, type NotifySimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { PostgresPreferenceStore } from '../notify/preferences.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { staffFor } from '../test-staff.ts';
import { runLoad } from '../wallet/loads.ts';
import { HOLD_MS } from './holds.ts';
import { SYSTEM_ACTOR } from './opt-out.ts';
import { PaymentRequestNotices, PAYER_TEXTS_PER_DAY, REQUEST_DECLINED_TEMPLATE, REQUEST_RECEIVED_TEMPLATE, REQUEST_TEXTS_PER_DAY } from './request-notices.ts';
import { MAX_PARTICIPANTS, payKey, REQUEST_TTL_MS, type PaymentRequestView, type SplitView } from './requests.ts';
import { RECEIVED_TEMPLATE, runSend } from './send.ts';

let db: TestDatabase;
let app: App;
let host: SimulatorHost;
let staffKeys: Awaited<ReturnType<typeof generateKeyPair>>;
const T0 = new Date('2026-11-10T09:00:00Z');
const DAY = 86_400_000;
let now = T0;
const NOTE = 'ארוחת ערב with Yossi';

interface Member {
  id: string;
  phone: string;
}
let n = 0;
const sim = () => host.simulators.notify as NotifySimulator;
const ils = (minor: string) => ({ minor, currency: 'ILS' });
const key = () => `t1752-key-${++n}`;

async function member(phone?: string): Promise<Member> {
  const m = { id: uuidv7(T0), phone: phone ?? `+9725060${String(++n).padStart(5, '0')}` };
  await app.services.identity.createUser({ partyId: m.id, phone: m.phone, status: 'active', roles: ['member'], createdAt: T0.toISOString() });
  await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'IL', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${m.id}`, m.id, T0]);
  await app.services.displayNames.set(m.id, { firstName: 'Shoshana', lastName: 'Friedlander' }, T0);
  return m;
}
const pair = async (): Promise<[Member, Member]> => [await member(), await member()];
const call = async (who: Member, method: string, url: string, body?: unknown, k = key()) => {
  const { accessToken } = await app.services.tokens.issue({ partyId: who.id, deviceId: `phone-${who.id.slice(-6)}`, roles: ['member'] });
  return dispatch(app, { method, url, headers: { authorization: `Bearer ${accessToken}`, 'idempotency-key': k }, rawBody: body === undefined ? '' : JSON.stringify(body), now });
};
const ask = async (from: Member, to: Member, minor = '5000', k = key()) => {
  const r = await call(from, 'POST', '/v1/requests', { payerPartyId: to.id, amount: ils(minor), note: NOTE }, k);
  expect(r.status).toBe(201);
  return r.body as PaymentRequestView;
};
const decline = (who: Member, id: string) => call(who, 'POST', `/v1/requests/${id}/decline`);
const fund = (m: Member, minor: bigint) => runLoad(app.services.loads, { payerPartyId: m.id, memberPartyId: m.id, method: 'card', amount: money(minor, 'ILS'), paymentMethodId: 'pm_ok' }, `fund-${m.id}`, now);
const pay = (who: Member, id: string) => app.services.requests.pay(who.id, id, now);
const texts = (m: Member, template?: string) => sim().sent.filter((x) => x.to === m.phone && (template === undefined || x.template === template));
const statusOf = async (id: string) => (await app.services.requests.get(id))!.status;
const count = async (from: Member) => Number((await db.query<{ n: string }>('select count(*) as n from ops.payment_request where requester_party_id = $1', [from.id])).rows[0]!.n);

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost();
  staffKeys = await generateKeyPair('ES256');
  const staffJwks = [{ ...(await exportJWK(staffKeys.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' }];
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => now, staffJwks, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true, 'phase1.requestLink': true, 'phase1.phoneOptOut': true }) });
}, 60_000);
afterAll(async () => db.close());
afterEach(() => {
  now = T0;
  vi.restoreAllMocks();
});

describe('payment request notices (T-1752, REQ-PAY-004)', () => {
  describe('a request arrives', () => {
    it('sends the payer one text, with the amount and the request id only, under the key of the request', async () => {
      const [a, b] = await pair();
      const send = vi.spyOn(sim(), 'send');
      const r = await ask(a, b, '123450');
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({ channel: 'sms', to: b.phone, template: 'p2p.request_received', locale: 'en', data: { amount: '₪1,234.50', requestId: r.id }, category: 'money' }, `request:${r.id}:received`);
      expect(texts(a)).toEqual([]);
    });

    it('is in the language of the payer, whatever the requester reads', async () => {
      const [a, b] = await pair();
      await new PostgresPreferenceStore(db).set(b.id, { language: 'he' }, T0);
      await ask(a, b);
      await ask(b, a);
      expect(texts(b)).toMatchObject([{ locale: 'he', data: { amount: '\u206750.00\u00a0₪\u2069' } }]);
      expect(texts(a)).toMatchObject([{ locale: 'en', data: { amount: '₪50.00' } }]);
    });

    it('a replay under the same key sends none, and two calls at once under one key send one', async () => {
      const [a, b] = await pair();
      const send = vi.spyOn(sim(), 'send');
      const k = key();
      const first = await ask(a, b, '5000', k);
      expect((await ask(a, b, '5000', k)).id).toBe(first.id);
      expect(send).toHaveBeenCalledTimes(1);
      const same = key();
      const [x, y] = await Promise.all([ask(a, b, '700', same), ask(a, b, '700', same)]);
      expect(x.id).toBe(y.id);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('a split to three sends three, one each, and its replay none', async () => {
      const [a, b, c, d] = [await member(), await member(), await member(), await member()];
      const body = { total: ils('20000'), participants: [b.id, c.id, d.id, a.id], note: NOTE };
      const k = key();
      const split = (await call(a, 'POST', '/v1/splits', body, k)).body as SplitView;
      expect((await call(a, 'POST', '/v1/splits', body, k)).status).toBe(201);
      for (const m of [b, c, d]) {
        const mine = split.requests.find((r) => r.payerPartyId === m.id)!;
        expect(texts(m)).toMatchObject([{ template: REQUEST_RECEIVED_TEMPLATE, data: { amount: '₪50.00', requestId: mine.id } }]);
      }
      expect(texts(a)).toEqual([]);
    });

    it('a claimed link sends none; declining its request tells the requester', async () => {
      const [a, b] = await pair();
      const link = (await call(a, 'POST', '/v1/p2p/request-links', { amount: ils('5000') })).body as { token: string };
      const claimed = await call(b, 'POST', '/v1/p2p/request-links/claim', { token: link.token });
      expect(claimed.status).toBeLessThan(300);
      expect([...texts(a), ...texts(b)]).toEqual([]);
      await decline(b, (claimed.body as PaymentRequestView).id);
      expect(texts(a)).toMatchObject([{ template: REQUEST_DECLINED_TEMPLATE }]);
    });

    it('a refused request sends none', async () => {
      const [a, b] = await pair();
      expect((await call(a, 'POST', '/v1/requests', { payerPartyId: b.id, amount: ils('0') })).status).toBe(422);
      expect((await call(a, 'POST', '/v1/requests', { payerPartyId: a.id, amount: ils('100') })).status).toBe(422);
      expect([...texts(a), ...texts(b)]).toEqual([]);
    });

    it('goes out once the request is stored and outside any transaction', async () => {
      const [a, b] = await pair();
      let open = 0;
      const transaction = db.transaction.bind(db);
      vi.spyOn(db, 'transaction').mockImplementation(async (fn) => {
        open += 1;
        try {
          return await transaction(fn);
        } finally {
          open -= 1;
        }
      });
      const seen: [number, string][] = [];
      vi.spyOn(sim(), 'send').mockImplementation(async (x) => {
        seen.push([open, await statusOf(x.data['requestId']!)]);
        return { messageId: 'm', channel: 'sms', status: 'sent' };
      });
      const r = await ask(a, b);
      await decline(b, r.id);
      expect((await call(a, 'POST', '/v1/splits', { total: ils('9000'), participants: [b.id] })).status).toBe(201);
      expect(seen).toEqual([[0, 'open'], [0, 'declined'], [0, 'open']]);
    });

    it('in quiet hours it waits for their end, and so does the text of a decline; each goes once (T-1853)', async () => {
      const [a, b] = await pair();
      const send = vi.spyOn(sim(), 'send');
      now = new Date('2026-11-10T23:30:00Z'); // 01:30 in Jerusalem
      const k = key();
      const r = await ask(a, b, '5000', k);
      await ask(a, b, '5000', k);
      await decline(b, r.id);
      expect(send).not.toHaveBeenCalled();
      now = new Date('2026-11-11T05:00:00Z'); // 07:00
      for (let i = 0; i < 2; i += 1) await app.services.noticeGate.release(now, 50);
      // Both are due at the same instant, so either may go first.
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls.map(([x, id]) => [x.to, x.template, x.data, id])).toEqual(expect.arrayContaining([
        [b.phone, REQUEST_RECEIVED_TEMPLATE, { amount: '₪50.00', requestId: r.id }, `request:${r.id}:received`],
        [a.phone, REQUEST_DECLINED_TEMPLATE, { amount: '₪50.00', requestId: r.id }, `request:${r.id}:declined`],
      ]));
    });

    it('a member who turned money messages off gets neither text, and no line is written (T-1853)', async () => {
      const [a, b] = await pair();
      const warn = vi.spyOn(console, 'warn');
      for (const m of [a, b]) await new PostgresPreferenceStore(db).set(m.id, { optOut: ['money'] }, T0);
      await decline(b, (await ask(a, b)).id);
      expect([...texts(a), ...texts(b)]).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe('a run that stopped before the texts', () => {
    /** The next run ends once its requests are stored, before it tells anybody. */
    const stopsBeforeTexts = () => vi.spyOn(PaymentRequestNotices.prototype, 'received').mockRejectedValueOnce(new Error('stopped'));
    const post = (who: Member, to: Member, k: string) => call(who, 'POST', '/v1/requests', { payerPartyId: to.id, amount: ils('5000') }, k);

    it('a create: the retry tells the payer, and a second retry does not', async () => {
      const [a, b] = await pair();
      const k = key();
      stopsBeforeTexts();
      expect((await post(a, b, k)).status).toBeGreaterThanOrEqual(500);
      expect(await count(a)).toBe(1);
      expect(texts(b)).toEqual([]);
      const send = vi.spyOn(sim(), 'send');
      const r = await post(a, b, k);
      expect(r.status).toBe(201);
      expect(texts(b)).toMatchObject([{ template: REQUEST_RECEIVED_TEMPLATE, data: { requestId: (r.body as PaymentRequestView).id } }]);
      await post(a, b, k);
      expect(send).toHaveBeenCalledTimes(1);
      expect(await count(a)).toBe(1);
    });

    it('a split: the retry tells each payer once, and a second retry nobody', async () => {
      const [a, b, c] = [await member(), await member(), await member()];
      const k = key();
      const split = () => call(a, 'POST', '/v1/splits', { total: ils('9000'), participants: [b.id, c.id] }, k);
      stopsBeforeTexts();
      expect((await split()).status).toBeGreaterThanOrEqual(500);
      const send = vi.spyOn(sim(), 'send');
      for (let i = 0; i < 2; i += 1) expect((await split()).status).toBe(201);
      expect([texts(b).length, texts(c).length]).toEqual([1, 1]);
      expect(send).toHaveBeenCalledTimes(2);
      expect(await count(a)).toBe(2);
    });

    it('a split that fails at the third insert leaves none, and the retry makes and tells all three once', async () => {
      const [a, b, c, d] = [await member(), await member(), await member(), await member()];
      const k = key();
      const split = () => call(a, 'POST', '/v1/splits', { total: ils('20000'), participants: [b.id, c.id, d.id] }, k);
      let inserts = 0;
      const failing = (query: typeof db.query): typeof db.query => async (sql, params) => {
        if (sql.includes('insert into ops.payment_request') && (inserts += 1) === 3) throw new Error('down');
        return query(sql, params);
      };
      const [query, transaction] = [db.query.bind(db), db.transaction.bind(db)];
      vi.spyOn(db, 'query').mockImplementation(failing(query) as never);
      vi.spyOn(db, 'transaction').mockImplementation((fn) => transaction((tx) => fn({ query: failing(tx.query.bind(tx)) })));
      expect((await split()).status).toBeGreaterThanOrEqual(500);
      vi.restoreAllMocks();
      expect(inserts).toBe(3);
      expect(await count(a)).toBe(0);
      expect([b, c, d].flatMap((m) => texts(m))).toEqual([]);
      const r = await split();
      expect(r.status).toBe(201);
      expect((r.body as SplitView).requests).toHaveLength(3);
      await split();
      expect(await count(a)).toBe(3);
      for (const m of [b, c, d]) expect(texts(m)).toHaveLength(1);
    });

    it('another member with the same key is refused and nobody is told; the requester\'s own retry still tells', async () => {
      const [a, b] = await pair();
      const other = await member();
      const [k, s] = [key(), key()];
      const split = (who: Member) => call(who, 'POST', '/v1/splits', { total: ils('9000'), participants: [b.id] }, s);
      stopsBeforeTexts();
      await post(a, b, k);
      stopsBeforeTexts();
      await split(a);
      for (const r of [await post(other, b, k), await split(other)]) expect(r.body).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(texts(b)).toEqual([]);
      await post(a, b, k);
      await split(a);
      expect(texts(b)).toHaveLength(2);
    });

    it('a request that is no longer open, or past its 14 days, is not told on a retry', async () => {
      const [a, b] = await pair();
      const [k, old] = [key(), key()];
      stopsBeforeTexts();
      await post(a, b, k);
      stopsBeforeTexts();
      await post(a, b, old);
      const { id } = (await db.query<{ id: string }>('select id from ops.payment_request where idempotency_key = $1', [k])).rows[0]!;
      await decline(b, id);
      expect((await post(a, b, k)).body).toMatchObject({ status: 'declined' });
      now = new Date(T0.getTime() + REQUEST_TTL_MS);
      expect((await post(a, b, old)).status).toBe(201);
      expect(texts(b)).toEqual([]);
    });
  });

  describe('who gets no text', () => {
    it('a payer whose number is on the opt-out list: the request is made as usual and counts as any other', async () => {
      const [a, off, b] = [await member(), await member(), await member()];
      await app.services.phoneOptOuts.record(off.phone, SYSTEM_ACTOR, now);
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) ids.push((await ask(a, off)).id);
      expect(texts(off)).toEqual([]);
      expect(((await call(off, 'GET', '/v1/requests')).body as { items: PaymentRequestView[] }).items.map((x) => x.id).sort()).toEqual(ids.sort());
      for (let i = 0; i < REQUEST_TEXTS_PER_DAY; i += 1) await ask(a, b);
      expect(texts(b)).toHaveLength(REQUEST_TEXTS_PER_DAY - 3);
    });

    it('a payer who opted out through staff, or closed their account, after a request of the night and before its text went (T-2007)', async () => {
      const NIGHT = new Date('2026-11-09T23:00:00Z'); // 01:00 in Israel
      const MORNING = new Date('2026-11-10T05:00:00Z'); // 07:00
      now = NIGHT;
      const [a, off, gone, told] = [await member(), await member(), await member(), await member()];
      const [r, s] = [await ask(a, off), await ask(a, gone)];
      await ask(a, told);
      const staff = await (await staffFor(db, 'carol', ['compliance'], { key: staffKeys.privateKey, now })).token(now);
      expect((await dispatch(app, { method: 'POST', url: '/v1/admin/phone-opt-outs', headers: { authorization: `Bearer ${staff}` }, rawBody: JSON.stringify({ phone: off.phone }), now })).status).toBe(201);
      await app.services.identity.setUserStatus(gone.id, 'closed');
      now = MORNING;
      expect((await app.services.noticeGate.release(now, 50)).map((x) => x.outcome).sort()).toEqual(['dropped', 'dropped', 'sent']);
      expect([texts(off), texts(gone)]).toEqual([[], []]);
      expect(texts(told)).toHaveLength(1);
      expect(((await call(off, 'GET', '/v1/requests')).body as { items: PaymentRequestView[] }).items.map((x) => [x.id, x.status])).toEqual([[r.id, 'open']]);
      expect(await statusOf(s.id)).toBe('open');
    });

    it('a payer whose account closed while the request was being made; it counts as any other', async () => {
      const [a, b] = await pair();
      const query = db.query.bind(db);
      vi.spyOn(db, 'query').mockImplementation(async (sql, params) => {
        const r = await query(sql, params);
        if (sql.includes('insert into ops.payment_request')) await app.services.identity.setUserStatus(b.id, 'closed');
        return r as never;
      });
      await ask(a, b);
      expect(texts(b)).toEqual([]);
      vi.restoreAllMocks();
      const c = await member();
      for (let i = 0; i < REQUEST_TEXTS_PER_DAY; i += 1) await ask(a, c);
      expect(texts(c)).toHaveLength(REQUEST_TEXTS_PER_DAY - 1);
    });

    it('a requester whose account is closed, on a decline and on the release of a held payment', async () => {
      const [a, b] = await pair();
      await fund(b, 200_000n);
      const [no, held] = [await ask(a, b), await ask(a, b, '60000')];
      expect(await pay(b, held.id)).toMatchObject({ transfer: { state: 'pending_hold' } });
      await app.services.identity.setUserStatus(a.id, 'closed');
      expect((await decline(b, no.id)).body).toMatchObject({ status: 'declined' });
      now = new Date(now.getTime() + HOLD_MS);
      expect(await runSend(app.services.p2p, { fromPartyId: b.id, toPartyId: a.id, amount: money(60_000n, 'ILS') }, payKey(held.id), now)).toMatchObject({ transfer: { state: 'settled' } });
      expect(texts(a)).toEqual([]);
    });
  });

  describe('a request is declined', () => {
    it('sends the requester one text; a repeated and a concurrent decline none more', async () => {
      const [a, b] = await pair();
      const [r, s] = [await ask(a, b), await ask(a, b, '70000')];
      const send = vi.spyOn(sim(), 'send');
      expect((await decline(b, r.id)).status).toBe(200);
      expect((await decline(b, r.id)).body).toMatchObject({ status: 'declined' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({ channel: 'sms', to: a.phone, template: 'p2p.request_declined', locale: 'en', data: { amount: '₪50.00', requestId: r.id }, category: 'money' }, `request:${r.id}:declined`);
      const both = await Promise.all([decline(b, s.id), decline(b, s.id)]);
      expect(both.map((x) => (x.body as PaymentRequestView).status)).toEqual(['declined', 'declined']);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('a decline that read an open request and found it already declined sends none', async () => {
      const [a, b] = await pair();
      const r = await ask(a, b);
      const stale = (await app.services.requests.get(r.id))!;
      await decline(b, r.id);
      const send = vi.spyOn(sim(), 'send');
      vi.spyOn(app.services.requests, 'get').mockResolvedValueOnce(stale);
      expect((await decline(b, r.id)).body).toMatchObject({ status: 'declined' });
      expect(send).not.toHaveBeenCalled();
    });

    it('a cancel sends none', async () => {
      const [a, b] = await pair();
      const r = await ask(a, b);
      const before = sim().sent.length;
      expect((await call(a, 'POST', `/v1/requests/${r.id}/cancel`)).body).toMatchObject({ status: 'cancelled' });
      expect(sim().sent).toHaveLength(before);
    });

    it.each(['decline first', 'pay first'] as const)('decline racing pay leaves one outcome and its one text: %s', async (order) => {
      const [a, b] = await pair();
      await fund(b, 20_000n);
      const r = await ask(a, b);
      const calls = [() => decline(b, r.id), () => pay(b, r.id)];
      await Promise.allSettled((order === 'pay first' ? calls.reverse() : calls).map((f) => f()));
      const status = await statusOf(r.id);
      expect(['declined', 'paid']).toContain(status);
      expect(texts(a).map((x) => x.template)).toEqual([status === 'paid' ? RECEIVED_TEMPLATE : REQUEST_DECLINED_TEMPLATE]);
    });
  });

  describe('a request is paid', () => {
    it('the requester gets one text in all, the one of the send, and a second pay adds none', async () => {
      const [a, b] = await pair();
      await fund(b, 20_000n);
      const r = await ask(a, b);
      const paid = await pay(b, r.id);
      await pay(b, r.id);
      expect(texts(a)).toMatchObject([{ template: 'money.p2p_received', data: { amount: '₪50.00', transferId: paid.transfer.id } }]);
      expect(texts(b)).toHaveLength(1); // the arrival
    });

    it('a held payment tells the requester at the release and not before', async () => {
      const [a, b] = await pair();
      await fund(b, 200_000n);
      const r = await ask(a, b, '60000');
      expect(await pay(b, r.id)).toMatchObject({ status: 'open', transfer: { state: 'pending_hold' } });
      expect(texts(a)).toEqual([]);
      now = new Date(now.getTime() + HOLD_MS);
      for (let i = 0; i < 2; i += 1) await runSend(app.services.p2p, { fromPartyId: b.id, toPartyId: a.id, amount: money(60_000n, 'ILS') }, payKey(r.id), now);
      expect(texts(a)).toMatchObject([{ template: RECEIVED_TEMPLATE, data: { amount: '₪600.00' } }]);
    });
  });

  describe('the texts of one requester in 24 hours', () => {
    it('is the size of the largest split', () => {
      expect(REQUEST_TEXTS_PER_DAY).toBe(20);
      expect(REQUEST_TEXTS_PER_DAY).toBe(MAX_PARTICIPANTS);
    });

    it('the 21st request is made without a text, whoever is asked and whatever became of the others; one after the window sends again', async () => {
      const [a, b, c, other] = [await member(), await member(), await member(), await member()];
      // Declining does not give a text back.
      for (let i = 0; i < REQUEST_TEXTS_PER_DAY; i += 1) await decline(b, (await ask(a, b)).id);
      expect(texts(b, REQUEST_RECEIVED_TEMPLATE)).toHaveLength(REQUEST_TEXTS_PER_DAY);
      now = new Date(T0.getTime() + DAY - 1);
      const past = [await ask(a, b), await ask(a, c)];
      for (const r of past) expect(await statusOf(r.id)).toBe('open');
      expect(texts(b, REQUEST_RECEIVED_TEMPLATE)).toHaveLength(REQUEST_TEXTS_PER_DAY);
      expect(texts(c)).toEqual([]);
      // Another requester has their own.
      await ask(other, c);
      expect(texts(c)).toHaveLength(1);
      now = new Date(T0.getTime() + DAY);
      await ask(a, c);
      expect(texts(c)).toHaveLength(2);
    });

    it('a request made past the limit is never told: a retry after the window sends none, and a new request does', async () => {
      const [a, b, c] = [await member(), await member(), await member()];
      for (let i = 0; i < REQUEST_TEXTS_PER_DAY; i += 1) await ask(a, b);
      const k = key();
      now = new Date(T0.getTime() + DAY / 2);
      const r = await ask(a, c, '5000', k);
      now = new Date(T0.getTime() + DAY);
      expect((await ask(a, c, '5000', k)).id).toBe(r.id);
      expect(texts(c)).toEqual([]);
      // It took none of the new day's texts.
      for (let i = 0; i <= REQUEST_TEXTS_PER_DAY; i += 1) await ask(a, c);
      expect(texts(c)).toHaveLength(REQUEST_TEXTS_PER_DAY);
    });

    it('a split that passes the limit makes every request and sends the texts that are left', async () => {
      const a = await member();
      const b = await member();
      for (let i = 0; i < REQUEST_TEXTS_PER_DAY - 1; i += 1) await ask(a, b);
      const rest = [await member(), await member(), await member()];
      expect((await call(a, 'POST', '/v1/splits', { total: ils('20000'), participants: rest.map((m) => m.id) })).status).toBe(201);
      expect(await count(a)).toBe(REQUEST_TEXTS_PER_DAY + 2);
      expect(rest.flatMap((m) => texts(m))).toHaveLength(1);
    });

    it('a key shaped like that of a claimed link is refused and tells nobody (T-1993)', async () => {
      const [a, b] = await pair();
      await expect(app.services.requests.create(a.id, { payerPartyId: b.id, amount: { minor: '100', currency: 'ILS' } }, `request-link:${uuidv7(T0)}:claim`, now)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(texts(b)).toEqual([]);
    });

    it('the counts are read after the lock of the requester and then that of the payer', async () => {
      const [a, b] = await pair();
      const seen: string[] = [];
      const transaction = db.transaction.bind(db);
      vi.spyOn(db, 'transaction').mockImplementation((fn) => transaction((tx) => fn({ query: (sql, params) => (seen.push(sql), tx.query(sql, params)) })));
      await ask(a, b);
      const at = (part: string) => seen.findIndex((q) => q.includes(part));
      expect(at(`pg_advisory_xact_lock(hashtextextended('request-text:'`)).toBe(0);
      expect(at(`pg_advisory_xact_lock(hashtextextended('request-text-payer:'`)).toBe(1);
      expect(at('count(*)')).toBe(2);
      expect(at('insert into ops.workflow_marker')).toBe(4);
    });
  });

  describe('the texts one payer gets in 24 hours (T-2130)', () => {
    const inbox = async (who: Member) => ((await call(who, 'GET', '/v1/requests')).body as { items: PaymentRequestView[] }).items.map((x) => x.id);
    /** One request to `payer` from each of `n` new members. */
    const askedByNew = async (payer: Member, n: number) => {
      for (let i = 0; i < n; i += 1) await ask(await member(), payer);
    };

    it('is 20', () => {
      expect(PAYER_TEXTS_PER_DAY).toBe(20);
    });

    it('20 requests from 20 people send 20 texts; the next sends none, is in the inbox and is never told; a text is possible again 24 hours after the first', async () => {
      const payer = await member();
      await askedByNew(payer, 1);
      now = new Date(T0.getTime() + 60_000);
      await askedByNew(payer, PAYER_TEXTS_PER_DAY - 1);
      expect(texts(payer)).toHaveLength(PAYER_TEXTS_PER_DAY);

      now = new Date(T0.getTime() + DAY - 1);
      const [late, k] = [await member(), key()];
      const past = await ask(late, payer, '5000', k);
      expect(past.status).toBe('open');
      expect(await inbox(payer)).toContain(past.id);
      expect(texts(payer)).toHaveLength(PAYER_TEXTS_PER_DAY);

      now = new Date(T0.getTime() + DAY);
      expect((await ask(late, payer, '5000', k)).id).toBe(past.id);
      expect(texts(payer)).toHaveLength(PAYER_TEXTS_PER_DAY);
      // Only the first has left the window: one more text, and no second.
      await askedByNew(payer, 2);
      expect(texts(payer)).toHaveLength(PAYER_TEXTS_PER_DAY + 1);
    });

    it('a text past the limit of the requester does not use up that of the payer', async () => {
      const [a, other, payer, b] = [await member(), await member(), await member(), await member()];
      for (let i = 0; i < REQUEST_TEXTS_PER_DAY; i += 1) await ask(a, other);
      for (let i = 0; i < 3; i += 1) await ask(a, payer);
      expect(texts(payer)).toEqual([]);
      for (let i = 0; i < PAYER_TEXTS_PER_DAY; i += 1) await ask(b, payer);
      expect(texts(payer)).toHaveLength(PAYER_TEXTS_PER_DAY);
    });

    it('a text past the limit of the payer does not use up that of the requester', async () => {
      const [a, full, b, fresh] = [await member(), await member(), await member(), await member()];
      for (let i = 0; i < PAYER_TEXTS_PER_DAY; i += 1) await ask(b, full);
      for (let i = 0; i < 3; i += 1) await ask(a, full);
      expect(texts(full)).toHaveLength(PAYER_TEXTS_PER_DAY);
      for (let i = 0; i < REQUEST_TEXTS_PER_DAY; i += 1) await ask(a, fresh);
      expect(texts(fresh)).toHaveLength(REQUEST_TEXTS_PER_DAY);
    });

    it('a request whose first marker is already taken takes nothing from the payer on a retry', async () => {
      const [a, payer, b, k] = [await member(), await member(), await member(), key()];
      const post = () => call(a, 'POST', '/v1/requests', { payerPartyId: payer.id, amount: ils('5000') }, k);
      vi.spyOn(PaymentRequestNotices.prototype, 'received').mockRejectedValueOnce(new Error('stopped'));
      await post();
      const { id } = (await db.query<{ id: string }>('select id from ops.payment_request where idempotency_key = $1', [k])).rows[0]!;
      await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, claim) values ('request_text', $1, 1, $2, $3)`, [a.id, String(now.getTime()), id]);
      expect((await post()).status).toBe(201);
      expect(texts(payer)).toEqual([]);
      for (let i = 0; i < PAYER_TEXTS_PER_DAY; i += 1) await ask(b, payer);
      expect(texts(payer)).toHaveLength(PAYER_TEXTS_PER_DAY);
    });

    it('a payer who opted out gets none, whoever asks', async () => {
      const payer = await member();
      await app.services.phoneOptOuts.record(payer.phone, SYSTEM_ACTOR, now);
      await askedByNew(payer, 3);
      expect(texts(payer)).toEqual([]);
      expect(await inbox(payer)).toHaveLength(3);
    });
  });

  describe('a text that fails', () => {
    const lines = () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      return () => warn.mock.calls.map((c) => c.join(' '));
    };

    it('the answers stay 201 and 200, the request moves, and each failure is one line without a phone', async () => {
      const [a, b] = await pair();
      const logged = lines();
      vi.spyOn(app.services.noticeGate, 'send').mockRejectedValue(new Error(`no route to ${b.phone}`));
      const r = await ask(a, b);
      const no = await decline(b, r.id);
      expect(no).toMatchObject({ status: 200, body: { status: 'declined' } });
      expect(logged().map((l) => JSON.parse(l) as unknown)).toEqual([
        { level: 'warn', event: 'payment_request.received_text_failed', requestId: r.id },
        { level: 'warn', event: 'payment_request.declined_text_failed', requestId: r.id },
      ]);
    });

    it('a text the provider answers as failed is a line too', async () => {
      const [a, b] = await pair();
      const logged = lines();
      vi.spyOn(sim(), 'send').mockResolvedValue({ messageId: 'm', channel: 'sms', status: 'failed', failureCode: 'UNSUBSCRIBED' });
      const r = await ask(a, b);
      expect(logged()).toEqual([JSON.stringify({ level: 'warn', event: 'payment_request.received_text_failed', requestId: r.id })]);
    });

    it('a text the provider did not take goes by a later release, once, and is no line (T-1853)', async () => {
      const [a, b] = await pair();
      const logged = lines();
      const send = vi.spyOn(sim(), 'send').mockRejectedValueOnce(new Error('down'));
      await ask(a, b);
      expect(texts(b)).toEqual([]);
      now = new Date(T0.getTime() + 5 * 60_000);
      for (let i = 0; i < 2; i += 1) await app.services.noticeGate.release(now, 50);
      expect(texts(b)).toHaveLength(1);
      expect(send).toHaveBeenCalledTimes(2);
      expect(logged()).toEqual([]);
    });

    it('one payer of a split that cannot be reached leaves the others told', async () => {
      const [a, down, b] = [await member(), await member('+15550000001'), await member()]; // the simulator's outage number
      await new PostgresPreferenceStore(db).set(down.id, { timeZone: 'Asia/Jerusalem' }, T0); // day for a +1 number too
      const logged = lines();
      expect((await call(a, 'POST', '/v1/splits', { total: ils('9000'), participants: [down.id, b.id] })).status).toBe(201);
      expect(texts(b)).toHaveLength(1);
      // Theirs is kept for a later try, and is no line.
      expect((await db.query('select state, attempts from notify.queued_notice where party_id = $1', [down.id])).rows).toEqual([{ state: 'queued', attempts: 1 }]);
      expect(logged()).toEqual([]);
    });

    it('a count or a lookup that cannot be read sends nothing and changes no answer', async () => {
      const [a, b] = await pair();
      const logged = lines();
      const transaction = vi.spyOn(db, 'transaction').mockRejectedValue(new Error('down'));
      const r = await ask(a, b);
      transaction.mockRestore();
      vi.spyOn(app.services.phoneOptOuts, 'isOptedOut').mockRejectedValue(new Error('down'));
      const s = await ask(a, b);
      expect([await statusOf(r.id), await statusOf(s.id)]).toEqual(['open', 'open']);
      expect(texts(b)).toEqual([]);
      expect(logged()).toHaveLength(2);
    });

    it('a template the provider has no copy for is refused by the adapter: the answers stand', async () => {
      const [a, b] = await pair();
      const logged = lines();
      const sendTextMessage = vi.fn(async () => ({ messageId: 'm' }));
      const eum = new EumSmsNotifyAdapter({ client: { sendTextMessage }, originationIdentity: 'phone-test', templates: { 'auth.otp': { en: '{{code}}', he: '{{code}}' } } });
      await expect(eum.send({ channel: 'sms', to: b.phone, template: REQUEST_RECEIVED_TEMPLATE, locale: 'en', data: {}, category: 'money' }, key())).rejects.toBeInstanceOf(NotifyError);
      vi.spyOn(sim(), 'send').mockImplementation((x, k) => eum.send(x, k));
      const r = await ask(a, b);
      expect((await decline(b, r.id)).status).toBe(200);
      expect(sendTextMessage).not.toHaveBeenCalled();
      expect(logged()).toHaveLength(2);
    });
  });

  it('no text of a request holds a name, a note or a link', () => {
    const all = sim().sent.filter((x) => x.template.startsWith('p2p.request_'));
    expect(all.length).toBeGreaterThan(REQUEST_TEXTS_PER_DAY);
    for (const x of all) {
      expect(Object.keys(x.data).sort()).toEqual(['amount', 'requestId']);
      expect(JSON.stringify(x.data)).not.toMatch(/Shoshana|Friedlander|Yossi|ארוחת|http|\/\//);
    }
  });
});
