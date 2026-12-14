// TST-CRD-008 (T-0686): a card-network dispute event opens one ops case and later events record the outcome on it.
// Owner decision O8: case only. No dispute event posts a journal, moves a balance or places a hold; the case
// carries the clearing journal id so finance can propose a correction from it (T-0685).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { uuidv7 } from '@zuz/domain';
import { type CardIssuingPort, type CardIssuingSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { staffFor } from '../test-staff.ts';
import type { OpsCase } from '../admin/cases.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { endKey } from './settlement.ts';

let db: TestDatabase;
let app: App;
let sim: CardIssuingSimulator;
let privateKey: CryptoKey;
const NOW = new Date('2026-12-07T09:00:00Z');
const MERCHANT = { name: 'Super-Pharm', mcc: '5912', country: 'IL' };
let card: string;
let wallet: string;

const token = (sub: string, roles: string[]) =>
  staffFor(db, sub, roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));

const hook = (signed: { headers: Record<string, string>; rawBody: string }) => dispatch(app, { method: 'POST', url: '/v1/hooks/card-issuing', headers: signed.headers, rawBody: signed.rawBody, now: NOW });
const ils = (minor: bigint) => ({ minor, currency: 'ILS' as const });
const balance = async () => app.services.ledger.balance(wallet, 'ILS');
const journalCount = async () => Number((await db.query<{ n: string }>(`select count(*)::text as n from ledger.journal`)).rows[0]!.n);
const cases = async () => (await db.query<{ id: string; kind: string; status: string; payload: Record<string, unknown> }>(`select id, kind, status, payload from ops.case where kind = 'card_dispute' order by opened_at, id`)).rows;

/** Authorises and clears a purchase; returns the auth id. */
async function purchase(minor: bigint): Promise<string> {
  const signed = sim.authorize(card, { amount: { minor, currency: 'ILS' }, merchant: MERCHANT, channel: 'pos' });
  const r = await dispatch(app, { method: 'POST', url: '/v1/jit/card-authorizations', headers: signed.headers, rawBody: signed.rawBody, now: NOW });
  expect(r.body).toMatchObject({ result: 'APPROVED' });
  const authId = (JSON.parse(signed.rawBody) as { authId: string }).authId;
  expect(await hook(sim.clear(authId, ils(minor)))).toMatchObject({ status: 200 });
  return authId;
}
const journalOf = async (authId: string) => (await db.query<{ id: string }>(`select id from ledger.journal where idempotency_key = $1`, [endKey(authId)])).rows[0]!.id;

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const host = new SimulatorHost();
  sim = host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;
  app = createApp({ db, registry: host.registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW, flags: new StaticFlags(undefined, { 'card.virtual': true }) });
  const party = uuidv7(NOW);
  const s = await app.services.kyc.start(party, 'T2', 'kyc-dsp', NOW);
  await dispatch(app, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: 'evt-dsp', sessionId: s.sessionId, status: 'approved' }), now: NOW });
  card = (await db.query<{ processor_card_id: string }>(`select processor_card_id from cards.card where party_id = $1`, [party])).rows[0]!.processor_card_id;
  wallet = await app.services.accounts.memberAccount(party, 'wallet', 'ILS');
  const p = await app.services.accounts.systemAccount('partner_settlement', 'ILS');
  await app.services.ledger.post({ idempotencyKey: 'load:dsp', kind: 'load', postings: [{ accountId: p, currency: 'ILS', amountMinor: 100_000n }, { accountId: wallet, currency: 'ILS', amountMinor: -100_000n }] });
}, 60_000);
afterAll(async () => db.close());

describe('card disputes (TST-CRD-008)', () => {
  it('opened: one card_dispute case with the amount, the authorisation and the clearing journal; no money moves', async () => {
    const authId = await purchase(2_500n);
    const journal = await journalOf(authId);
    const before = { journals: await journalCount(), balance: await balance() };

    const r = await hook(sim.dispute('opened', { disputeId: 'dp_1', authId, amount: ils(2_500n) }));
    expect(r).toMatchObject({ status: 200, body: { duplicate: false } });

    const open = (await cases()).filter((c) => c.payload['authId'] === authId);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: 'card_dispute', status: 'open', payload: { authId, amount: { minor: '2500', currency: 'ILS' }, journalId: journal } });
    expect(await journalCount()).toBe(before.journals);
    expect(await balance()).toBe(before.balance);
    // The vendor id is only in ops.external_ref.
    const ref = await db.query<{ entity_id: string }>(`select entity_id from ops.external_ref where entity_type = 'card_dispute' and provider = 'card-issuing' and external_id = 'dp_1'`);
    expect(ref.rows[0]?.entity_id).toBe(open[0]!.id);
  });

  it('a replayed event changes nothing; a new event id for the same dispute still leaves one case', async () => {
    const authId = await purchase(1_100n);
    const signed = sim.dispute('opened', { disputeId: 'dp_2', authId, amount: ils(1_100n) });
    await hook(signed);
    const snapshot = JSON.stringify(await cases());
    const journals = await journalCount();
    expect(await hook(signed)).toMatchObject({ status: 200, body: { duplicate: true } });
    expect(JSON.stringify(await cases())).toBe(snapshot);

    expect(await hook(sim.dispute('opened', { disputeId: 'dp_2', authId, amount: ils(1_100n), eventId: 'dsp_dp_2_again' }))).toMatchObject({ status: 200 });
    expect((await cases()).filter((c) => c.payload['authId'] === authId)).toHaveLength(1);
    expect(JSON.stringify(await cases())).toBe(snapshot);
    expect(await journalCount()).toBe(journals);
  });

  it('won and lost record the outcome on the case and post nothing', async () => {
    const a = await purchase(900n);
    const b = await purchase(1_300n);
    await hook(sim.dispute('opened', { disputeId: 'dp_won', authId: a, amount: ils(900n) }));
    await hook(sim.dispute('opened', { disputeId: 'dp_lost', authId: b, amount: ils(1_300n) }));
    const before = { journals: await journalCount(), balance: await balance() };

    expect(await hook(sim.dispute('won', { disputeId: 'dp_won', authId: a, amount: ils(900n) }))).toMatchObject({ status: 200 });
    expect(await hook(sim.dispute('lost', { disputeId: 'dp_lost', authId: b, amount: ils(1_300n) }))).toMatchObject({ status: 200 });

    const all = await cases();
    expect(all.find((c) => c.payload['authId'] === a)).toMatchObject({ status: 'open', payload: { outcome: 'won', outcomeEventId: 'dsp_dp_won_won', journalId: await journalOf(a) } });
    expect(all.find((c) => c.payload['authId'] === b)).toMatchObject({ status: 'open', payload: { outcome: 'lost' } });
    expect(await journalCount()).toBe(before.journals);
    expect(await balance()).toBe(before.balance);
  });

  it('the first outcome is immutable: lost then won keeps lost, records both and flags the conflict', async () => {
    const authId = await purchase(700n);
    await hook(sim.dispute('opened', { disputeId: 'dp_rev', authId, amount: ils(700n) }));
    await hook(sim.dispute('lost', { disputeId: 'dp_rev', authId, amount: ils(700n) }));
    await hook(sim.dispute('won', { disputeId: 'dp_rev', authId, amount: ils(700n) }));
    const c = (await cases()).find((x) => x.payload['authId'] === authId)!;
    expect(c.payload).toMatchObject({ outcome: 'lost', outcomeEventId: 'dsp_dp_rev_lost', outcomeConflict: true });
    expect(c.payload['outcomeHistory']).toMatchObject([{ outcome: 'lost', eventId: 'dsp_dp_rev_lost' }, { outcome: 'won', eventId: 'dsp_dp_rev_won' }]);
  });

  it('the same outcome under a new event id adds one history entry per event id and no conflict; a replay changes nothing', async () => {
    const authId = await purchase(650n);
    await hook(sim.dispute('opened', { disputeId: 'dp_same', authId, amount: ils(650n) }));
    const lost = sim.dispute('lost', { disputeId: 'dp_same', authId, amount: ils(650n) });
    await hook(lost);
    await hook(sim.dispute('lost', { disputeId: 'dp_same', authId, amount: ils(650n), eventId: 'dsp_dp_same_lost_2' }));
    const after = (await cases()).find((x) => x.payload['authId'] === authId)!;
    expect(after.payload['outcomeHistory']).toHaveLength(2);
    expect(after.payload['outcomeConflict']).toBeUndefined();
    expect(await hook(lost)).toMatchObject({ body: { duplicate: true } });
    expect((await cases()).find((x) => x.payload['authId'] === authId)).toEqual(after);
  });

  it('an outcome naming another authorisation than the case is refused and stays unprocessed', async () => {
    const authId = await purchase(310n);
    await hook(sim.dispute('opened', { disputeId: 'dp_mismatch', authId, amount: ils(310n) }));
    await hook(sim.dispute('won', { disputeId: 'dp_mismatch', authId: 'auth_other', amount: ils(310n) }));
    const ev = await db.query<{ processed_at: unknown; error: string | null }>(`select processed_at, error from ops.inbound_event where provider = 'card-issuing' and event_id = 'dsp_dp_mismatch_won'`);
    expect(ev.rows[0]).toMatchObject({ processed_at: null, error: expect.stringContaining('different authorisation') });
    expect((await cases()).find((x) => x.payload['authId'] === authId)!.payload['outcome']).toBeUndefined();
  });

  it('a vendor id already linked to another entity rolls the open back and leaves the event unprocessed', async () => {
    await db.query(`insert into ops.external_ref (entity_type, entity_id, provider, external_id) values ('other_thing', $1, 'card-issuing', 'dp_clash')`, [uuidv7(NOW)]);
    const before = (await cases()).length;
    await hook(sim.dispute('opened', { disputeId: 'dp_clash', authId: 'auth_clash', amount: ils(100n) }));
    const ev = await db.query<{ processed_at: unknown; error: string | null }>(`select processed_at, error from ops.inbound_event where provider = 'card-issuing' and event_id = 'dsp_dp_clash_opened'`);
    expect(ev.rows[0]).toMatchObject({ processed_at: null, error: expect.stringContaining('already linked') });
    expect((await cases()).length).toBe(before);
  });

  it('opened with no clearing journal found: journalId is null, with the reason', async () => {
    const authId = 'auth_never_cleared';
    await hook(sim.dispute('opened', { disputeId: 'dp_nojournal', authId, amount: ils(400n) }));
    const c = (await cases()).find((x) => x.payload['authId'] === authId);
    expect(c?.payload).toMatchObject({ journalId: null, journalIdReason: expect.stringContaining('no clearing journal') });
  });

  it('an outcome for a dispute never opened stays unprocessed for replay, and writes nothing', async () => {
    const before = (await cases()).length;
    const r = await hook(sim.dispute('won', { disputeId: 'dp_unknown', authId: 'auth_x', amount: ils(100n) }));
    // The router answers 200 and keeps the event unprocessed, with the error, for the replay tool.
    expect(r.status).toBe(200);
    const ev = await db.query<{ processed_at: unknown; error: string | null }>(`select processed_at, error from ops.inbound_event where provider = 'card-issuing' and event_id = 'dsp_dp_unknown_won'`);
    expect(ev.rows[0]).toMatchObject({ processed_at: null, error: expect.stringContaining('dp_unknown') });
    expect((await cases()).length).toBe(before);
  });

  it('the admin cases list shows the kind', async () => {
    const r = await dispatch(app, { method: 'GET', url: '/v1/admin/cases?kind=card_dispute', headers: { authorization: `Bearer ${await token('finance-b', ['finance'])}` }, rawBody: '', now: NOW });
    const items = (r.body as { items: OpsCase[] }).items;
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items.every((i) => i.kind === 'card_dispute')).toBe(true);
    expect(items[0]!.summary).toContain('Card dispute');
  });
});
