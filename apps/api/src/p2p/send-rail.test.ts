// TST-PAY-005 (T-1731, REQ-PAY-005): one member key is one send on one rail. A key that names a per-diem send never posts a ledger send, a key that
// names a transfer never becomes a per-diem send, and a closed key can create neither. PGlite runs one transaction at a time, so what two
// connections do to each other is in send-rail.pg.test.ts.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SIM_OTP_CODE, SimPasskeyDevice } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { IntentService } from '../intents/service.ts';
import { makeRequest } from '../test-http.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { runLoad } from '../wallet/loads.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { claimSendKey, CLOSED_KEY_KIND, closedKeySubject, closeSendKey, insertSend, isClosed, mintSendIds, moveSend, type SendRail, type SendState } from '../wallet/per-diem-send-store.ts';
import { holdKey } from './holds.ts';
import { settleKey } from './send.ts';

const NOW = new Date('2026-12-22T09:00:00Z');
const LATER = new Date(NOW.getTime() + 2 * 60 * 60_000);

let db: TestDatabase;
let app: App;
let n = 0;

interface Member {
  partyId: string;
  access: string;
  stepUp: string;
  device: SimPasskeyDevice;
}

async function register(): Promise<Member> {
  const s = app.services;
  const started = await s.otp.start({ phone: `+97250${String(2_000_000 + ++n)}`, locale: 'en' });
  const verified = await s.otp.verify({ otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' });
  const device = new SimPasskeyDevice();
  const r1 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'd', deviceName: 'd' });
  const r2 = await s.passkeys.register({ otpSessionToken: verified.otpSessionToken!, deviceId: 'd', deviceName: 'd', response: await device.register(r1.options!) });
  const access = r2.tokens!.accessToken;
  const principal = await s.tokens.verifyAccess(access);
  const su = await s.stepUp.start(principal);
  const stepUp = (await s.stepUp.complete(principal, await device.authenticate(su.options))).stepUpToken;
  const session = await s.kyc.start(principal.partyId, 'T1', `kyc-${principal.partyId}`, NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-kyc-${principal.partyId}`, sessionId: session.sessionId, status: 'approved' }), now: NOW });
  return { partyId: principal.partyId, access, stepUp, device };
}

const fund = (m: Member, minor = 100_000n) => runLoad(app.services.loads, { payerPartyId: m.partyId, memberPartyId: m.partyId, method: 'card', amount: money(minor, 'USD'), paymentMethodId: 'pm_ok' }, `fund-${m.partyId}`, NOW);
const call = (from: Member, url: string, body: unknown, key: string) =>
  dispatch(app, { method: 'POST', url, headers: { authorization: `Bearer ${from.access}`, 'idempotency-key': key, 'x-step-up': from.stepUp }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const send = (from: Member, to: Member, key: string, minor = '1000', extra: Record<string, unknown> = {}) => call(from, '/v1/transfers', { toPartyId: to.partyId, amount: { minor, currency: 'USD' }, ...extra }, key);
const available = async (m: Member) => (await app.services.accounts.purses(m.partyId)).find((p) => p.currency === 'USD')!.available.minor;
const count = async (from: string, params: unknown[]) => (await db.query<{ n: number }>(`select count(*)::int as n from ${from}`, params)).rows[0]!.n;

/** A per-diem send recorded by the store alone, then moved to the state asked for. */
async function perDiemSend(partyId: string, key: string, state: SendState = 'started') {
  const start = state === 'held' || state === 'cancelled' ? 'held' : 'started';
  const s = await db.transaction((tx) =>
    insertSend(tx, mintSendIds(NOW), { fromPartyId: partyId, idempotencyKey: key, senderEnrolmentId: randomUUID(), recipientEnrolmentId: randomUUID(), toPartyId: randomUUID(), amount: money(500n, 'USD'), market: 'IL', state: start, ...(start === 'held' ? { holdReleasesAt: LATER } : {}), now: NOW }),
  );
  if (state !== start) expect(await db.transaction((tx) => moveSend(tx, s.id, start, state, { now: NOW }))).toBe(true);
  return { ...s, state };
}
const claim = (partyId: string, key: string, rail: SendRail) => db.transaction((tx) => claimSendKey(tx, partyId, key, rail));
const CONFLICT = { code: 'IDEMPOTENCY_CONFLICT', message: 'This Idempotency-Key already names another operation' };
const CLOSED = { code: 'IDEMPOTENCY_CONFLICT', extra: { reason: 'start_new_send' } };

beforeAll(async () => {
  db = await createTestDatabase();
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'p2p.enabled': true, 'phase1.recipientContext': true }) });
}, 60_000);
afterAll(async () => db.close());

describe('one key, one rail (TST-PAY-005)', () => {
  it('a key with a per-diem send refuses POST /transfers with 409 and leaves no transfer, journal, hold or context row', async () => {
    const [a, b] = [await register(), await register()];
    await fund(a);
    const extra = { recipientContext: { category: 'soldier', israelConnection: 'Lone soldier' } };
    // 200.00 to a new person would hold; 10.00 would settle at once. Neither happens, whatever state the per-diem send is in.
    for (const [state, minor] of [['started', '1000'], ['held', '20000'], ['failed', '1000'], ['cancelled', '20000']] as const) {
      const key = `rail-pd-${state}`;
      await perDiemSend(a.partyId, key, state);
      expect((await send(a, b, key, minor, extra)).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT', detail: CONFLICT.message });
      expect(await count('ops.transfer where idempotency_key = $1', [key])).toBe(0);
      expect(await count('ledger.journal where idempotency_key in ($1, $2)', [settleKey(key), holdKey(key)])).toBe(0);
    }
    expect(await count('ops.transfer_recipient_context c join ops.transfer t on t.id = c.transfer_id where t.from_party_id = $1', [a.partyId])).toBe(0);
    expect(await available(a)).toBe(100_000n);
    expect((await send(a, b, 'rail-pd-other-key', '1000', extra)).status).toBe(201);
  });

  it('a key with a transfer refuses the per-diem rail, whoever made the transfer; a free key passes on both', async () => {
    const [a, b] = [await register(), await register()];
    await fund(a);
    expect((await send(a, b, 'rail-ledger-1')).status).toBe(201);
    await expect(claim(a.partyId, 'rail-ledger-1', 'per_diem')).rejects.toMatchObject(CONFLICT);
    await expect(claim(b.partyId, 'rail-ledger-1', 'per_diem')).rejects.toMatchObject(CONFLICT);
    await expect(claim(a.partyId, `fund-${a.partyId}`, 'per_diem')).rejects.toMatchObject(CONFLICT);
    await claim(a.partyId, 'rail-free-key', 'per_diem');
    await claim(a.partyId, 'rail-free-key', 'ledger');
    // The per-diem rail answers its own send as a replay: the claim lets it through to the store.
    await perDiemSend(a.partyId, 'rail-own-key');
    await claim(a.partyId, 'rail-own-key', 'per_diem');
    await expect(claim(a.partyId, 'rail-own-key', 'ledger')).rejects.toMatchObject(CONFLICT);
  });

  it('another member\'s per-diem send under the same key refuses nothing on the ledger', async () => {
    const [a, b, other] = [await register(), await register(), await register()];
    await fund(a);
    await perDiemSend(other.partyId, 'rail-shared-key');
    expect((await send(a, b, 'rail-shared-key')).body).toMatchObject({ state: 'settled' });
  });

  it('a ledger replay answers as before, even over a per-diem send or a closed marker recorded under its key', async () => {
    const [a, b] = [await register(), await register()];
    await fund(a);
    const first = await send(a, b, 'rail-replay-1');
    expect(first.status).toBe(201);
    expect((await send(a, b, 'rail-replay-1')).body).toEqual(first.body);
    // Around the claim: the replay reads the transfer and never asks about the rail again.
    await perDiemSend(a.partyId, 'rail-replay-1');
    expect((await send(a, b, 'rail-replay-1')).body).toEqual(first.body);

    // No call of the store writes both; a marker put there directly still loses to the transfer.
    const second = await send(a, b, 'rail-replay-2');
    await putMarker(db, { kind: CLOSED_KEY_KIND, subjectId: closedKeySubject(a.partyId, 'rail-replay-2'), value: 'closed' });
    expect((await send(a, b, 'rail-replay-2')).body).toEqual(second.body);
    await claim(a.partyId, 'rail-replay-2', 'ledger');
    await expect(claim(a.partyId, 'rail-replay-2', 'per_diem')).rejects.toMatchObject({ ...CONFLICT, extra: {} });
    expect(await available(a)).toBe(98_000n);
  });

  it('a paid request and an agent intent still settle for a member with a per-diem send', async () => {
    const [a, b] = [await register(), await register()];
    await fund(a);
    await perDiemSend(a.partyId, 'rail-mine');

    const req = (await call(b, '/v1/requests', { payerPartyId: a.partyId, amount: { minor: '1500', currency: 'USD' } }, 'rail-req-1')).body as { id: string };
    expect((await call(a, `/v1/requests/${req.id}/pay`, undefined, 'rail-pay-1')).body).toMatchObject({ status: 'paid', transfer: { state: 'settled' } });

    const intents = new IntentService(db, app.services.transfers, app.services.stepUp, { p2p: app.services.p2p, loads: app.services.loads, cards: app.services.cards }, new StaticFlags(undefined, { 'p2p.enabled': true }), async () => undefined);
    const grantId = uuidv7();
    await db.query(`insert into agent.client (client_id, name, metadata, fetched_at) values ('https://a.example/c', 'A', '{}', now()) on conflict do nothing`);
    await db.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, 'https://a.example/c', $2, $3, 'active', now())`, [grantId, a.partyId, ['p2p:propose']]);
    const i = await intents.propose({ grantId, partyId: a.partyId, kind: 'p2p', payload: { fromPartyId: a.partyId, toPartyId: b.partyId, amount: { minor: '700', currency: 'USD' } } }, NOW);
    const principal = await app.services.tokens.verifyAccess(a.access);
    const approved = await intents.approve(makeRequest({ method: 'POST', path: '/intents/x/approve', headers: { 'Idempotency-Key': `appr-${uuidv7()}`, 'X-Step-Up': a.stepUp }, principal, now: NOW }), i.id, 'k');
    expect(approved.transfer).toMatchObject({ state: 'settled', idempotencyKey: `intent:${i.id}` });
    expect(await available(a)).toBe(97_800n);
  });
});

describe('closeSendKey (TST-PAY-005)', () => {
  const markers = async () => count('ops.workflow_marker where kind = $1', [CLOSED_KEY_KIND]);

  it('with no send it closes the key: twice is the same, and both rails refuse it for that member alone', async () => {
    const [a, b] = [await register(), await register()];
    await fund(a);
    await fund(b);
    const before = await markers();
    expect(await closeSendKey(db, a.partyId, 'close-empty-1')).toBeUndefined();
    expect(await closeSendKey(db, a.partyId, 'close-empty-1')).toBeUndefined();
    expect(await markers()).toBe(before + 1);
    for (const rail of ['ledger', 'per_diem'] as const) await expect(claim(a.partyId, 'close-empty-1', rail)).rejects.toMatchObject(CLOSED);
    expect((await send(a, b, 'close-empty-1')).body).toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT', reason: 'start_new_send' });
    expect(await count('ops.transfer where idempotency_key = $1', ['close-empty-1'])).toBe(0);
    await claim(b.partyId, 'close-empty-1', 'per_diem');
    expect((await send(b, a, 'close-empty-1')).body).toMatchObject({ state: 'settled' });
  });

  it('a key that the member\'s own transfer holds is never reported as unsent: 409, and no marker', async () => {
    const [a, b] = [await register(), await register()];
    await fund(a);
    expect((await send(a, b, 'close-ledger-1')).status).toBe(201);
    const before = await markers();
    for (const key of ['close-ledger-1', `fund-${a.partyId}`]) await expect(closeSendKey(db, a.partyId, key)).rejects.toMatchObject({ ...CONFLICT, extra: { reason: 'other_operation' } });
    expect(await markers()).toBe(before);
    expect(await isClosed(db, a.partyId, 'close-ledger-1')).toBe(false);
    // Another member sent nothing under it, so for them it closes; the sender's replay is untouched.
    expect(await closeSendKey(db, b.partyId, 'close-ledger-1')).toBeUndefined();
    expect(await isClosed(db, b.partyId, 'close-ledger-1')).toBe(true);
    expect((await send(a, b, 'close-ledger-1')).body).toMatchObject({ state: 'settled' });
  });

  it('with a send, in every state, it answers the send, writes no marker and changes nothing', async () => {
    const a = await register();
    for (const state of ['held', 'started', 'settled', 'returned', 'failed', 'cancelled'] as const) {
      const key = `close-${state}-1`;
      const s = await perDiemSend(a.partyId, key, state);
      const before = await markers();
      expect(await closeSendKey(db, a.partyId, key)).toMatchObject({ id: s.id, state });
      expect(await markers()).toBe(before);
      await claim(a.partyId, key, 'per_diem');
    }
  });

  it('the marker is never deleted or changed as club_app', async () => {
    const a = await register();
    await closeSendKey(db, a.partyId, 'close-forever-1');
    await expect(db.asRole('club_app', (q) => q.query('delete from ops.workflow_marker where kind = $1', [CLOSED_KEY_KIND]))).rejects.toThrow(/only a failed-owner marker/);
    await expect(db.asRole('club_app', (q) => q.query(`update ops.workflow_marker set kind = 'x' where kind = $1`, [CLOSED_KEY_KIND]))).rejects.toThrow(/permission denied/);
    await expect(claim(a.partyId, 'close-forever-1', 'per_diem')).rejects.toMatchObject(CLOSED);
  });
});
