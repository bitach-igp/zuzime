// TST-WAL-011, TST-WAL-005 (T-2089, REQ-WAL-016): a member's account does not close over a load on the per-diem rail that was collected and is not in
// their per-diem yet, over a top-up that has not ended, or while a person has the case of one; and a closure refunds the purse from purse loads only.
// PGlite and the simulators: the race of the closure with the send turn is in closure-lock.pg.test.ts.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, type AdvanceableClock } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { linkRef } from '../ops/external-ref.ts';
import { putMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { TransferState } from '../transfers/state-machine.ts';
import { PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey, refundKey, unresolvedPerDiemMoney } from './closure.ts';
import { runLoad } from './loads.ts';
import { PER_DIEM_RAIL, RAIL_MARKER, TOPUP_STUCK_CASE, topUpCaseKey, topUpKey } from './per-diem-topup.ts';

const NOW = new Date('2026-12-29T09:00:00Z');
const usd = (minor: bigint) => money(minor, 'USD');
const STATES: readonly TransferState[] = ['created', 'submitted', 'pending_hold', 'pending', 'settled', 'failed', 'reversed', 'cancelled'];

let db: TestDatabase;
let app: App;
let institution: string;
let phones = 0;
beforeAll(async () => {
  db = await createTestDatabase();
  const host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  app = createApp({ db, registry: host.registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), pii, identity: new PostgresIdentityRepository(db, pii) });
  institution = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [institution]);
}, 60_000);
afterAll(() => db.close());

interface Member { party: string; enrolment: string }
/** An active member with one enrolment, no per-diem account at the bank and empty purses: only the top-up arms can stop their closure. */
async function member(): Promise<Member> {
  const [party, enrolment] = [uuidv7(), uuidv7()];
  await app.services.identity.createUser({ partyId: party, phone: `+1212555${String(2000 + phones++)}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, party]);
  return { party, enrolment };
}
async function transfer(kind: 'load' | 'topup', state: TransferState, to: string, o: { key?: string; from?: string } = {}): Promise<string> {
  const id = uuidv7();
  await db.query(
    `insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, market, created_at, updated_at) values ($1, $2, $3, $4, $5, 2500, 'USD', $6, 'US', $7, $7)`,
    [id, o.key ?? `${kind}-${id}`, kind, o.from ?? null, to, state, NOW],
  );
  return id;
}
async function railLoad(state: TransferState, to: string, from = to): Promise<string> {
  const id = await transfer('load', state, to, { from });
  await putMarker(db, { kind: RAIL_MARKER, subjectId: id, value: PER_DIEM_RAIL });
  return id;
}
const stuckCase = (loadId: string, status: string) =>
  db.query(`insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, $3, 'high', $4, '{}', $5)`, [uuidv7(), TOPUP_STUCK_CASE, topUpCaseKey(loadId), status, NOW]);
const unresolved = (m: Member) => unresolvedPerDiemMoney(db, m.party, [m.enrolment]);
const close = (m: Member) => app.services.closure.close(m.party, NOW);
const userStatus = async (m: Member) => (await app.services.identity.findUser(m.party))!.status;
const refunds = async (m: Member) => (await db.query<{ key: string; minor: string }>(`select idempotency_key as key, amount_minor::text as minor from ops.transfer where kind = 'refund' and from_party_id = $1`, [m.party])).rows;

describe('a closure waits for the money of a top-up (T-2089, TST-WAL-011)', () => {
  it.each(STATES)('a rail load that is %s', async (state) => {
    const m = await member();
    await railLoad(state, m.party);
    expect(await unresolved(m)).toBe(state === 'pending_hold' || state === 'pending');
  });

  it.each(STATES)('a top-up that is %s', async (state) => {
    const m = await member();
    const load = await railLoad('settled', m.party);
    await transfer('topup', state, m.party, { key: topUpKey(load, 1) });
    expect(await unresolved(m)).toBe(state !== 'settled' && state !== 'failed');
  });

  it.each(['open', 'investigating', 'resolved', 'dismissed'])('a stuck case that is %s, on a load that ended', async (status) => {
    const m = await member();
    await stuckCase(await railLoad('failed', m.party), status);
    expect(await unresolved(m)).toBe(status === 'open' || status === 'investigating');
  });

  it('it is the money of the member the load is for, whoever pays it, and a load on the purse rail is not read', async () => {
    const [m, payer, purse] = [await member(), await member(), await member()];
    await stuckCase(await railLoad('pending', m.party, payer.party), 'open');
    await transfer('topup', 'submitted', m.party);
    await transfer('load', 'pending', purse.party, { from: purse.party });
    expect([await unresolved(m), await unresolved(payer), await unresolved(purse)]).toEqual([true, false, false]);
  });

  it('POST /me/closure answers PER_DIEM_OPEN with one case that says money_in_flight, and closes once the load and its top-up have settled', async () => {
    const m = await member();
    const load = await railLoad('pending', m.party);
    const why = async () => (await db.query<{ status: string; why: string }>(`select status, payload->>'why' as why from ops.case where kind = $1 and dedupe_key = $2`, [PER_DIEM_CLOSURE_CASE, perDiemClosureCaseKey(m.party)])).rows;
    expect(await close(m)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    expect([await userStatus(m), await why()]).toEqual(['active', [{ status: 'open', why: 'money_in_flight' }]]);
    const topUp = await transfer('topup', 'submitted', m.party, { key: topUpKey(load, 1) });
    await app.services.transfers.apply(load, 'settle', NOW);
    expect(await close(m)).toMatchObject({ state: 'blocked', blockedReason: 'PER_DIEM_OPEN' });
    await app.services.transfers.apply(topUp, 'settle', NOW);
    expect(await close(m)).toMatchObject({ state: 'closed', refunds: [] });
    expect(await userStatus(m)).toBe('closed');
  });

  it('a rail load that is only submitted does not stop the closure: nothing was collected', async () => {
    const m = await member();
    await railLoad('submitted', m.party);
    expect(await close(m)).toMatchObject({ state: 'closed' });
  });
});

describe('a closure refunds the purse from purse loads only (T-2089, TST-WAL-005)', () => {
  /** A purse load of USD 30.00, then a settled rail load of USD 25.00 the provider also knows: the newer one, so it would be refunded first. */
  async function both(m: Member): Promise<{ purse: string; rail: string }> {
    const purse = await runLoad(app.services.loads, { payerPartyId: m.party, memberPartyId: m.party, method: 'card', amount: usd(3_000n), paymentMethodId: 'pm_ok' }, `load-${uuidv7()}`, NOW);
    const rail = await railLoad('pending', m.party);
    await linkRef(db, { entityType: 'transfer', entityId: rail, provider: (await db.query<{ provider: string }>(`select provider from ops.external_ref where entity_type = 'transfer' and entity_id = $1`, [purse.transfer.id])).rows[0]!.provider, externalId: `rail-${rail}` });
    await app.services.transfers.apply(rail, 'settle', NOW);
    return { purse: purse.transfer.id, rail };
  }

  it('a purse load and a settled rail load: the whole purse goes back against the purse load', async () => {
    const m = await member();
    const loads = await both(m);
    expect(await close(m)).toMatchObject({ state: 'closed', refunds: [{ amount: { minor: '3000', currency: 'USD' }, state: 'settled' }] });
    expect(await refunds(m)).toEqual([{ key: refundKey(m.party, loads.purse), minor: '3000' }]);
  });

  it('what the purse load cannot cover waits for a person, and is not taken from the rail load', async () => {
    const m = await member();
    const loads = await both(m);
    const wallet = (await app.services.accounts.purses(m.party)).find((p) => p.currency === 'USD')!.id;
    await db.query('update ops.account_balance set balance_minor = balance_minor - 1000 where account_id = $1', [wallet]);
    expect(await close(m)).toMatchObject({ state: 'blocked', blockedReason: 'NO_REFUND_SOURCE' });
    expect(await refunds(m)).toEqual([{ key: refundKey(m.party, loads.purse), minor: '3000' }]);
  });
});
