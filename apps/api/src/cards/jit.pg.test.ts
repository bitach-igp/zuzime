// T-0064 on real Postgres (REQ-CRD-003): the grants of migrations ledger/0028, billing/0006 and audit/0002 are exactly what a card
// authorisation needs. PGlite has no roles, so only a real server shows it. Runs only when TEST_PG_URL (owner) and TEST_PG_JIT_URL
// (connecting as club_jit) name a migrated Postgres 16; see handoff/desktop/T-0064-jit-grants.md.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { type CardIssuingPort, type CardIssuingSimulator } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { holdKey } from './jit.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { endAgentPurchasesFor } from '../intents/purchase-end.ts';
import { IntentService } from '../intents/service.ts';
import { PostgresLedger } from '../ledger/post.ts';
import { PG_WAIT_MS, roundNames, tagTransaction } from '../test-pg-wait.ts';

const ownerUrl = process.env['TEST_PG_URL'];
const jitUrl = process.env['TEST_PG_JIT_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = ownerUrl && jitUrl ? describe : describe.skip;
const NOW = new Date('2026-11-01T09:00:00Z');

// table -> privileges club_jit holds on it (S select, I insert, U update). Anything not listed holds none, and nothing holds D.
const EXPECTED: Record<string, string> = {
  'cards.card': 'S', 'cards.card_token': 'S',
  'ledger.account': 'S', 'ledger.journal': 'SI', 'ledger.posting': 'SI',
  'ops.account_balance': 'SIU', 'ops.fx_rate': 'S', 'ops.flag_state': 'S',
  'agent.pending_intent': 'SIU',
  'billing.membership': 'S', 'billing.plan_version': 'S', 'billing.entitlement_usage': 'SIU', 'billing.entitlement_consumption': 'SI',
};
const PRIV = { S: 'select', I: 'insert', U: 'update', D: 'delete' } as const;

run('club_jit on real Postgres', () => {
  let owner: PgDatabase;
  let jit: PgDatabase;
  let app: App;
  let sim: CardIssuingSimulator;
  let processorCardId = '';
  const party = uuidv7(NOW);

  async function authorize(card: string) {
    const signed = sim.authorize(card, { amount: { minor: 1_800n, currency: 'ILS' }, merchant: { name: 'Super-Pharm', mcc: '5912', country: 'IL' }, channel: 'pos' });
    return dispatch(app, { method: 'POST', url: '/v1/jit/card-authorizations', headers: signed.headers, rawBody: signed.rawBody, now: NOW });
  }

  beforeAll(async () => {
    owner = createPgDatabase(ownerUrl!, { max: 4 });
    jit = createPgDatabase(jitUrl!, { max: 4 });
    expect((await jit.query<{ u: string }>(`select current_user as u`)).rows[0]!.u).toBe('club_jit');
    const host = new SimulatorHost();
    freshSimulatorIds([host]);
    sim = host.registry.resolve<CardIssuingPort>('card-issuing', 'IL') as CardIssuingSimulator;
    const common = { registry: host.registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'card.virtual': true }) };
    // Seed as the owner: a T2 member with a virtual card and a funded wallet, as the full app does.
    const seed = createApp({ ...common, db: owner });
    const s = await seed.services.kyc.start(party, 'T2', `kyc-${party}`, NOW);
    await dispatch(seed, { method: 'POST', url: '/v1/hooks/kyc', headers: { 'x-sim-signature': 'sim' }, rawBody: JSON.stringify({ eventId: `evt-${party}`, sessionId: s.sessionId, status: 'approved' }), now: NOW });
    processorCardId = (await owner.query<{ processor_card_id: string }>(`select processor_card_id from cards.card where party_id = $1`, [party])).rows[0]!.processor_card_id;
    const wallet = await seed.services.accounts.memberAccount(party, 'wallet', 'ILS');
    const partner = await seed.services.accounts.systemAccount('partner_settlement', 'ILS');
    await seed.services.ledger.post({ idempotencyKey: `load:${party}`, kind: 'load', postings: [{ accountId: partner, currency: 'ILS', amountMinor: 50_000n }, { accountId: wallet, currency: 'ILS', amountMinor: -50_000n }] });
    // The authorisation process: the same app, but every statement runs as club_jit.
    app = createApp({ ...common, db: jit });
  }, 90_000);
  afterAll(async () => { await owner.close(); await jit.close(); });

  it('holds exactly the owner-approved privileges on every table and sequence, and no DELETE anywhere', async () => {
    const tables = (await owner.query<{ t: string }>(`select schemaname || '.' || tablename as t from pg_tables where schemaname not in ('pg_catalog','information_schema')`)).rows.map((r) => r.t);
    for (const t of tables) {
      const have = Object.keys(PRIV) as (keyof typeof PRIV)[];
      const got: string[] = [];
      for (const k of have) {
        const r = await owner.query<{ p: boolean }>(`select has_table_privilege('club_jit', $1, $2) as p`, [t, PRIV[k]]);
        if (r.rows[0]!.p) got.push(k);
      }
      expect({ table: t, privileges: got.sort().join('') }).toEqual({ table: t, privileges: (EXPECTED[t] ?? '').split('').sort().join('') });
    }
    const seqs = (await owner.query<{ s: string }>(`select schemaname || '.' || sequencename as s from pg_sequences`)).rows.map((r) => r.s);
    for (const q of seqs) {
      const r = await owner.query<{ u: boolean; s: boolean }>(`select has_sequence_privilege('club_jit', $1, 'usage') as u, has_sequence_privilege('club_jit', $1, 'select') as s`, [q]);
      expect({ seq: q, usage: r.rows[0]!.u }).toEqual({ seq: q, usage: false });
    }
  });

  it('approves an authorisation as club_jit, and a replay answers the same without a second hold', async () => {
    const signed = sim.authorize(processorCardId, { amount: { minor: 1_800n, currency: 'ILS' }, merchant: { name: 'Super-Pharm', mcc: '5912', country: 'IL' }, channel: 'pos' });
    const send = () => dispatch(app, { method: 'POST', url: '/v1/jit/card-authorizations', headers: signed.headers, rawBody: signed.rawBody, now: NOW });
    await authorize(processorCardId); // warm the pooled club_jit connections: the decision budget is short
    const first = await send();
    expect(first.body).toEqual({ result: 'APPROVED', holdAmount: { minor: '1800', currency: 'ILS' } });
    expect(await send()).toMatchObject({ body: first.body });
    const authId = (JSON.parse(signed.rawBody) as { authId: string }).authId;
    expect((await owner.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [holdKey(authId)])).rows[0]!.n).toBe(1);
  });

  it('declines an unknown card (a decision, not a database error)', async () => {
    const r = await authorize('card_unknown_to_us');
    expect(r.body).toEqual({ result: 'DECLINED', reason: 'UNKNOWN_CARD' });
  });

  it.each([
    [`update ledger.posting set amount_minor = 0`],
    [`delete from ledger.journal`],
    [`insert into ledger.account (id) values ($1)`],
    [`update ledger.account set currency = 'USD'`],
    [`select 1 from identity.user_account limit 1`],
    [`update ops.flag_state set value = true`],
  ])('is refused with 42501: %s', async (sql) => {
    await expect(jit.query(sql, sql.includes('$1') ? [uuidv7()] : [])).rejects.toMatchObject({ code: '42501' });
  });
});

// T-2126 (TST-CRD-008): taking an approval for an authorisation (`club_jit`) and a recovery (`club_app`) take turns on the intent's row.
(ownerUrl && jitUrl && appUrl ? describe : describe.skip)('taking an approval and a recovery on two connections (T-2126)', () => {
  let owner: PgDatabase;
  let jit: PgDatabase;
  let member: PgDatabase;
  const parties: string[] = [];

  beforeAll(() => {
    owner = createPgDatabase(ownerUrl!);
    jit = createPgDatabase(jitUrl!);
    member = createPgDatabase(appUrl!);
  });
  afterAll(async () => {
    await owner.query(`update agent.pending_intent set status = 'expired' where party_id = any($1::uuid[])`, [parties]);
    await Promise.all([owner.close(), jit.close(), member.close()]);
  });

  async function approved(): Promise<{ id: string; partyId: string }> {
    const id = uuidv7();
    const partyId = uuidv7();
    parties.push(partyId);
    await owner.query(`insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at, decided_at, decided_by) values ($1, $2, $3, 'limit_change', '{"action":"agent_purchase"}', 'approved', $4, $5, $3)`, [id, uuidv7(), partyId, new Date(NOW.getTime() + 3_600_000), NOW]);
    return { id, partyId };
  }
  const row = async (id: string) => (await owner.query<{ status: string; used: string | null }>(`select status, payload->>'consumedAuthId' as used from agent.pending_intent where id = $1`, [id])).rows[0];
  const intents = (db: Database) => new IntentService(db, undefined as never, undefined as never, undefined as never, new StaticFlags());

  /** A database whose statements run in transactions that carry `name` and, when `hold`, stay open until released. */
  const side = (base: PgDatabase, name: string, hold = false, lockTimeout?: string) => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    const transaction = <T,>(fn: (tx: SqlClient) => Promise<T>) =>
      base.transaction(async (raw) => {
        await tagTransaction(raw, name);
        if (lockTimeout) await raw.query(`select set_config('lock_timeout', $1, true)`, [lockTimeout]);
        const out = await fn({ query: <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => raw.query<R>(t, p) });
        if (hold) {
          enter();
          await gate;
        }
        return out;
      });
    const db: Database = { query: (t, p) => transaction((tx) => tx.query(t, p)), transaction };
    return { db, entered, release };
  };
  /** Whether the `waiter` side comes to wait on a lock the `holder` side has. */
  const waits = async (waiter: string, holder: string): Promise<boolean> => {
    for (const until = Date.now() + PG_WAIT_MS; Date.now() < until; await new Promise((r) => setTimeout(r, 25))) {
      const r = await owner.query(`select 1 from pg_stat_activity w join pg_stat_activity h on h.pid = any(pg_blocking_pids(w.pid)) where w.application_name = $1 and h.application_name = $2 and w.wait_event_type = 'Lock'`, [waiter, holder]);
      if (r.rows.length > 0) return true;
    }
    return false;
  };
  const recover = (db: Database, partyId: string) => db.transaction((tx) => endAgentPurchasesFor(tx, partyId, NOW));

  it('the recovery first: the use waits for it and takes nothing', async () => {
    const i = await approved();
    const names = roundNames('t2126', 'recovery', 'use');
    const first = side(member, names.recovery, true);
    const recovering = recover(first.db, i.partyId);
    await first.entered;
    // `club_jit` gives up a lock after 50 ms (db/roles.sql), less than it can take to see the wait here and end it: this use alone waits longer.
    const using = intents(side(jit, names.use, false, '10s').db).consumeAgentPurchase(i.id, 'auth-1');
    const waited = await waits(names.use, names.recovery);
    first.release();
    await recovering;
    expect(await using).toBe(false);
    expect(waited).toBe(true);
    expect(await row(i.id)).toEqual({ status: 'expired', used: null });
  }, 20_000);

  it('the use first: the recovery waits for it and the used approval stays, for that authorisation alone', async () => {
    const i = await approved();
    const names = roundNames('t2126', 'use', 'recovery');
    const first = side(jit, names.use, true);
    const using = intents(first.db).consumeAgentPurchase(i.id, 'auth-1');
    await first.entered;
    const recovering = recover(side(member, names.recovery).db, i.partyId);
    const waited = await waits(names.recovery, names.use);
    first.release();
    expect(await using).toBe(true);
    await recovering;
    expect(waited).toBe(true);
    await intents(jit).releaseAgentPurchase(i.id, 'auth-1');
    expect(await row(i.id)).toEqual({ status: 'approved', used: 'auth-1' });
    expect(await intents(jit).consumeAgentPurchase(i.id, 'auth-2')).toBe(false);
    expect(await intents(jit).consumeAgentPurchase(i.id, 'auth-1')).toBe(true);
  }, 20_000);

  describe('the posting of a hold takes the claim again (T-2264)', () => {
    /** An approval that one authorisation holds, and that authorisation's hold, not yet posted: two accounts that are no wallets. */
    async function claimed() {
      const i = await approved();
      const authId = `auth-${uuidv7()}`;
      expect(await intents(jit).consumeAgentPurchase(i.id, authId)).toBe(true);
      const [from, to] = [uuidv7(), uuidv7()];
      for (const id of [from, to]) await owner.query(`insert into ledger.account (id, owner_party_id, type, currency, normal_side) values ($1, $2, 'pending', 'ILS', 'C')`, [id, uuidv7()]);
      /** Posts the hold on `db`, taking the claim again as its last step. */
      const post = (db: Database) =>
        new PostgresLedger(db).postNoOverdraft(
          { idempotencyKey: holdKey(authId), kind: 'adjustment', postings: [{ accountId: from, currency: 'ILS', amountMinor: 100n }, { accountId: to, currency: 'ILS', amountMinor: -100n }] },
          undefined,
          async (tx) => expect(await intents(db).consumeAgentPurchase(i.id, authId, tx)).toBe(true),
        );
      const holds = async () => (await owner.query<{ n: number }>(`select count(*)::int as n from ledger.journal where idempotency_key = $1`, [holdKey(authId)])).rows[0]!.n;
      return { ...i, authId, post, holds };
    }
    /** Reads outside the posting run as they are; the posting transaction is the tagged one. */
    const posting = (base: PgDatabase, tagged: Database): Database => ({ query: (t, p) => base.query(t, p), transaction: (fn) => tagged.transaction(fn) });

    it('the posting first: a release waits for it, sees its hold and keeps the claim', async () => {
      const c = await claimed();
      const names = roundNames('t2264', 'post', 'release');
      const first = side(jit, names.post, true);
      const posted = c.post(posting(jit, first.db));
      await first.entered;
      const releasing = intents(side(member, names.release).db).releaseAgentPurchase(c.id, c.authId);
      const waited = await waits(names.release, names.post);
      first.release();
      await posted;
      await releasing;
      expect(waited).toBe(true);
      expect(await c.holds()).toBe(1);
      expect(await row(c.id)).toEqual({ status: 'approved', used: c.authId });
    }, 20_000);

    it('the release first: the posting waits for it and takes the claim again, so the hold spends the approval', async () => {
      const c = await claimed();
      const names = roundNames('t2264', 'release', 'post');
      const first = side(member, names.release, true);
      const releasing = intents(first.db).releaseAgentPurchase(c.id, c.authId);
      await first.entered;
      const posted = c.post(posting(member, side(member, names.post).db));
      const waited = await waits(names.post, names.release);
      first.release();
      await releasing;
      await posted;
      expect(waited).toBe(true);
      expect(await c.holds()).toBe(1);
      expect(await row(c.id)).toEqual({ status: 'approved', used: c.authId });
    }, 20_000);
  });
});
