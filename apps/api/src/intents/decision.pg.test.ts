// T-2100 (TST-AGT-006): a decline, an expiry and the transfer of an approval on two real connections as `club_app`. PGlite is
// one connection and cannot show them taking turns. Runs only when TEST_PG_URL and TEST_PG_URL_APP name a migrated
// Postgres 16 (CI's `postgres` job).
// T-2172 (TST-AGT-006): an approval and the member's end of the grant take turns: money moves and the proposal reads approved, or neither.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { AuditService } from '../audit/service.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, QueryResult, SqlClient } from '../db.ts';
import { endGrantsFor, revokeGrant } from '../oauth/grants.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { makeRequest } from '../test-http.ts';
import { TransferService } from '../transfers/service.ts';
import { endAgentPurchasesFor } from './purchase-end.ts';
import { IntentService, intentKey } from './service.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-11-10T09:00:00Z');
const PAST = new Date(NOW.getTime() + 3_600_001);

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};

run('one decision per intent on two connections (T-2100)', () => {
  let admin: PgDatabase;
  let a: PgDatabase;
  let b: PgDatabase;
  const parties: string[] = [];

  beforeAll(() => {
    admin = createPgDatabase(url!);
    a = createPgDatabase(appUrl!);
    b = createPgDatabase(appUrl!);
  });
  // Nothing pending stays behind for another file's sweep or notice.
  afterAll(async () => {
    await admin.query(`update agent.pending_intent set status = 'rejected' where status = 'pending' and party_id = any($1::uuid[])`, [parties]);
    await Promise.all([admin.close(), a.close(), b.close()]);
  });

  async function pending(): Promise<{ id: string; partyId: string }> {
    const id = uuidv7();
    const partyId = uuidv7();
    parties.push(partyId);
    await admin.query(`insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at) values ($1, $2, $3, 'p2p', '{}', 'pending', $4)`, [id, uuidv7(), partyId, new Date(NOW.getTime() + 3_600_000)]);
    return { id, partyId };
  }
  const status = async (id: string) => (await admin.query<{ status: string }>('select status from agent.pending_intent where id = $1', [id])).rows[0]!.status;
  const transfers = async (id: string) => (await admin.query('select 1 from ops.transfer where idempotency_key = $1', [intentKey(id)])).rows.length;

  const service = (db: Database) => new IntentService(db, new TransferService(db), undefined as never, undefined as never, new StaticFlags());

  /** The send's transfer under the intent key; `inside` runs in the insert's transaction, after the insert. */
  const make = (db: Database, i: { id: string; partyId: string }, name: string, inside: () => Promise<void> = async () => undefined) =>
    new TransferService(db).create(
      { idempotencyKey: intentKey(i.id), kind: 'p2p', fromPartyId: i.partyId, toPartyId: uuidv7(), amount: money(100n, 'ILS') },
      NOW,
      async (tx) => void (await tagTransaction(tx, name)),
      inside,
    );

  /** A database whose transactions carry `name` and, when `hold`, stop after their last statement until released. */
  const side = (base: PgDatabase, name: string, hold = false) => {
    const entered = deferred();
    const gate = deferred();
    const db: Database = {
      query: (t, p) => base.query(t, p),
      transaction: <T,>(fn: (tx: SqlClient) => Promise<T>) =>
        base.transaction(async (raw) => {
          await tagTransaction(raw, name);
          const out = await fn({ query: <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => raw.query<R>(t, p) });
          if (hold) {
            entered.release();
            await gate.p;
          }
          return out;
        }),
    };
    return { db, entered: entered.p, release: gate.release };
  };
  const waits = (like: string, waiter: string, holder: string) =>
    waitForLockWait(admin, { like, waiter, holder }).then(
      () => true,
      () => false,
    );

  it('a transfer under the key waits for a decline in progress and is then refused', async () => {
    const i = await pending();
    const names = roundNames('t2100', 'decline', 'send');
    const first = side(a, names.decline, true);
    const declining = service(first.db).reject({ partyId: i.partyId } as never, i.id, NOW);
    await first.entered;
    const sending = make(b, i, names.send).then(
      () => 'made',
      (e: Error) => e.message,
    );
    const waited = await waits('%insert into ops.transfer%', names.send, names.decline);
    first.release();
    await declining;
    expect(await sending).toContain('the intent is rejected');
    expect(waited).toBe(true);
    expect(await status(i.id)).toBe('rejected');
    expect(await transfers(i.id)).toBe(0);
  }, 20_000);

  it('a decline waits for a transfer being made under the key and then answers the state conflict', async () => {
    const i = await pending();
    const names = roundNames('t2100', 'send', 'decline');
    const entered = deferred();
    const gate = deferred();
    const sending = make(a, i, names.send, async () => {
      entered.release();
      await gate.p;
    });
    await entered.p;
    const declining = service(side(b, names.decline).db)
      .reject({ partyId: i.partyId } as never, i.id, NOW)
      .then(
        () => 'declined',
        (e: { code: string }) => e.code,
      );
    const waited = await waits('%agent.pending_intent where id = $1 for update%', names.decline, names.send);
    gate.release();
    await sending;
    expect(await declining).toBe('IDEMPOTENCY_CONFLICT');
    expect(waited).toBe(true);
    expect(await status(i.id)).toBe('pending');
  }, 20_000);

  it('a sweep leaves an intent whose transfer is being made, and the next one approves it', async () => {
    const i = await pending();
    const entered = deferred();
    const gate = deferred();
    const sending = make(a, i, roundNames('t2100', 'send').send, async () => {
      entered.release();
      await gate.p;
    });
    await entered.p;
    await service(b).expire(PAST);
    const during = await status(i.id);
    gate.release();
    await sending;
    expect(during).toBe('pending');
    await service(b).expire(PAST);
    expect(await status(i.id)).toBe('approved');
  }, 20_000);

  it('a transfer under the key waits for a sweep in progress and is then refused', async () => {
    const i = await pending();
    const names = roundNames('t2100', 'sweep', 'send');
    const first = side(a, names.sweep, true);
    const sweeping = service(first.db).expire(PAST);
    await first.entered;
    const sending = make(b, i, names.send).then(
      () => 'made',
      (e: Error) => e.message,
    );
    const waited = await waits('%insert into ops.transfer%', names.send, names.sweep);
    first.release();
    await sweeping;
    expect(await sending).toContain('the intent is expired');
    expect(waited).toBe(true);
    expect(await transfers(i.id)).toBe(0);
  }, 20_000);

  describe('a card purchase approval and a recovery (T-2126)', () => {
    async function purchase(): Promise<{ id: string; partyId: string }> {
      const id = uuidv7();
      const partyId = uuidv7();
      parties.push(partyId);
      await admin.query(`insert into agent.pending_intent (id, grant_id, party_id, kind, payload, status, expires_at) values ($1, $2, $3, 'limit_change', '{"action":"agent_purchase"}', 'pending', $4)`, [id, uuidv7(), partyId, new Date(NOW.getTime() + 3_600_000)]);
      return { id, partyId };
    }
    const stepUp = { isFresh: async () => true } as never;
    const approve = (db: Database, i: { id: string; partyId: string }) =>
      new IntentService(db, new TransferService(db), stepUp, undefined as never, new StaticFlags())
        .approve(makeRequest({ method: 'POST', path: '/intents/x/approve', headers: { 'X-Step-Up': 't' }, principal: { partyId: i.partyId, sessionId: 's' } as never, now: NOW }), i.id, 'k')
        .then(
          () => 'approved',
          (e: { code: string }) => e.code,
        );
    /** The approval's write, in a transaction that carries `name` and, when `hold`, stays open until released. */
    const writing = (base: PgDatabase, name: string, hold = false) => {
      const entered = deferred();
      const gate = deferred();
      const db: Database = {
        query: <R,>(t: string, p?: readonly unknown[]) =>
          /set status = 'approved'/.test(t)
            ? base.transaction(async (tx) => {
                await tagTransaction(tx, name);
                const out = await tx.query<R>(t, p);
                if (hold) {
                  entered.release();
                  await gate.p;
                }
                return out;
              })
            : base.query<R>(t, p),
        transaction: (fn) => base.transaction(fn),
      };
      return { db, entered: entered.p, release: gate.release };
    };
    const recover = (db: Database, partyId: string) => db.transaction((tx) => endAgentPurchasesFor(tx, partyId, NOW));
    const row = async (id: string) => (await admin.query<{ status: string; decided_by: string | null }>('select status, decided_by from agent.pending_intent where id = $1', [id])).rows[0];

    it('the recovery first: the approval waits for it and is refused', async () => {
      const i = await purchase();
      const names = roundNames('t2126', 'recovery', 'approve');
      const first = side(a, names.recovery, true);
      const recovering = recover(first.db, i.partyId);
      await first.entered;
      const approving = approve(writing(b, names.approve).db, i);
      const waited = await waits("%set status = 'approved'%", names.approve, names.recovery);
      first.release();
      await recovering;
      expect(await approving).toBe('IDEMPOTENCY_CONFLICT');
      expect(waited).toBe(true);
      expect(await row(i.id)).toEqual({ status: 'expired', decided_by: null });
    }, 20_000);

    it('the approval first: the recovery waits for it and ends the unused approval', async () => {
      const i = await purchase();
      const names = roundNames('t2126', 'approve', 'recovery');
      const first = writing(a, names.approve, true);
      const approving = approve(first.db, i);
      await first.entered;
      const recovering = recover(side(b, names.recovery).db, i.partyId);
      const waited = await waits('%order by id for update%', names.recovery, names.approve);
      first.release();
      await Promise.all([approving, recovering]);
      expect(waited).toBe(true);
      expect(await row(i.id)).toEqual({ status: 'expired', decided_by: null });
    }, 20_000);
  });

  describe('an approval and the member\'s end of the grant (T-2172)', () => {
    /** A pending send whose grant and client have rows. */
    async function granted() {
      const i = await pending();
      const grantId = (await admin.query<{ grant_id: string }>('select grant_id from agent.pending_intent where id = $1', [i.id])).rows[0]!.grant_id;
      const clientId = `https://assistant.example/${grantId}`;
      await admin.query(`insert into agent.client (client_id, name, metadata, status, fetched_at) values ($1, 'Assistant', '{}', 'active', $2)`, [clientId, NOW]);
      await admin.query(`insert into agent.grant (id, client_id, party_id, scopes, status, created_at) values ($1, $2, $3, '{p2p:propose}', 'active', $4)`, [grantId, clientId, i.partyId, NOW]);
      await admin.query(`update agent.pending_intent set payload = $2 where id = $1`, [i.id, JSON.stringify({ toPartyId: uuidv7(), amount: { minor: '100', currency: 'ILS' } })]);
      return { ...i, grantId };
    }
    type Granted = Awaited<ReturnType<typeof granted>>;
    /** The approval, its send being the transfer under the intent's key, made on a transaction that carries `name`. */
    const approve = (db: PgDatabase, i: Granted, name: string, inside?: () => Promise<void>, send: () => Promise<unknown> = () => make(db, i, name, inside)) =>
      new IntentService(db, new TransferService(db), { isFresh: async () => true } as never, { p2p: { send } } as never, new StaticFlags(undefined, { 'p2p.enabled': true }))
        .approve(makeRequest({ method: 'POST', path: '/intents/x/approve', headers: { 'X-Step-Up': 't' }, principal: { partyId: i.partyId, sessionId: 's' } as never, now: NOW }), i.id, 'k')
        .then(
          (r) => r.intent.status as string,
          (e: { code: string }) => e.code,
        );
    const end = (db: Database, i: Granted) => revokeGrant(db, new AuditService(db), { grantId: i.grantId, partyId: i.partyId, by: { partyId: i.partyId, role: 'member' }, reason: 'member revoked the assistant' }, NOW);
    const grantStatus = async (id: string) => (await admin.query<{ status: string }>('select status from agent.grant where id = $1', [id])).rows[0]!.status;

    it('the end first: the approval waits for it, is refused and moves no money', async () => {
      const i = await granted();
      const names = roundNames('t2172', 'end', 'approve');
      const entered = deferred();
      const gate = deferred();
      // Parked after the decline and before the audit chain's lock, which other files take too.
      const db: Database = {
        query: (t, p) => a.query(t, p),
        transaction: (fn) =>
          a.transaction(async (raw) => {
            await tagTransaction(raw, names.end);
            return fn({
              query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
                const r = await raw.query<R>(t, p);
                if (/^update agent\.pending_intent/.test(t)) {
                  entered.release();
                  await gate.p;
                }
                return r;
              },
            });
          }),
      };
      const ending = end(db, i);
      await entered.p;
      const approving = approve(b, i, names.approve);
      const waited = await waits('%insert into ops.transfer%', names.approve, names.end);
      gate.release();
      expect(await ending).toBe(true);
      expect(await approving).toBe('IDEMPOTENCY_CONFLICT');
      expect(waited).toBe(true);
      expect([await status(i.id), await grantStatus(i.grantId)]).toEqual(['rejected', 'revoked']);
      expect(await transfers(i.id)).toBe(0);
    }, 20_000);

    /** A database whose transaction stops after the end's decline until released, before the audit chain's lock. */
    const parkedAfterDecline = (name: string) => {
      const entered = deferred();
      const gate = deferred();
      const db: Database = {
        query: (t, p) => a.query(t, p),
        transaction: (fn) =>
          a.transaction(async (raw) => {
            await tagTransaction(raw, name);
            return fn({
              query: async <R,>(t: string, p?: readonly unknown[]): Promise<QueryResult<R>> => {
                const r = await raw.query<R>(t, p);
                if (/^update agent\.pending_intent/.test(t)) {
                  entered.release();
                  await gate.p;
                }
                return r;
              },
            });
          }),
      };
      return { db, entered: entered.p, release: gate.release };
    };

    it('an approval that finds the grant ended waits for a send being made under the key and leaves the proposal to be finished (T-2252, TST-AGT-006)', async () => {
      const i = await granted();
      await admin.query(`update agent.grant set status = 'revoked', revoked_at = $2 where id = $1`, [i.grantId, NOW]);
      const names = roundNames('t2252', 'send', 'approve');
      const entered = deferred();
      const gate = deferred();
      const sending = make(a, i, names.send, async () => {
        entered.release();
        await gate.p;
      });
      await entered.p;
      const approving = approve(side(b, names.approve).db as PgDatabase, i, names.approve);
      const waited = await waits('%agent.pending_intent where id = $1 for update%', names.approve, names.send);
      gate.release();
      await sending;
      expect(await approving).toBe('AGENT_NOT_ALLOWED');
      expect(waited).toBe(true);
      expect(await status(i.id)).toBe('pending');
      expect(await transfers(i.id)).toBe(1);
    }, 20_000);

    describe('a proposal and the end of its grant (T-2252, TST-AGT-001, TST-AGT-006)', () => {
      it('a send that fails while the end that kept it as started is still uncommitted leaves its proposal declined', async () => {
        const i = await granted();
        const names = roundNames('t2252', 'refused', 'end');
        const made = deferred();
        const fail = deferred();
        const transfers_ = new TransferService(b);
        const send = async () => {
          await make(b, i, roundNames('t2252', 'made').made);
          made.release();
          await fail.p;
          await transfers_.apply((await transfers_.byKey(intentKey(i.id)))!.id, 'fail', NOW, { failureCode: 'INSUFFICIENT_FUNDS' });
          throw new DomainError('INSUFFICIENT_FUNDS', 'Not enough in the purse for this transfer');
        };
        const approving = approve(side(b, names.refused).db as PgDatabase, i, names.refused, undefined, send);
        await made.p;
        const first = parkedAfterDecline(names.end);
        const ending = end(first.db, i);
        await first.entered;
        fail.release();
        const waited = await waits('%agent.pending_intent where id = $1 for update%', names.refused, names.end);
        first.release();
        expect(await ending).toBe(true);
        expect(await approving).toBe('INSUFFICIENT_FUNDS');
        expect(await status(i.id)).toBe('rejected');
        expect(waited).toBe(true);
      }, 20_000);

      /** The member's own end, and a recovery's: the end of every grant of the member inside its transaction. */
      const ends = {
        'the member\'s end': (db: Database, i: Granted) => end(db, i),
        'a recovery': (db: Database, i: Granted) => db.transaction((tx) => endGrantsFor(tx, i.partyId, NOW)),
      };
      const propose = (db: Database, i: Granted, notified: string[]) =>
        new IntentService(db, new TransferService(db), undefined as never, undefined as never, new StaticFlags(), async (_p, x) => void notified.push(x.id))
          .propose({ grantId: i.grantId, partyId: i.partyId, kind: 'p2p', payload: { toPartyId: uuidv7(), amount: { minor: '100', currency: 'ILS' } } }, NOW)
          .then(
            (x) => x.id,
            (e: { code: string }) => e.code,
          );
      const rowsOf = async (grantId: string) => (await admin.query<{ id: string; status: string }>('select id, status from agent.pending_intent where grant_id = $1 order by id', [grantId])).rows;

      it.each(Object.keys(ends) as (keyof typeof ends)[])('the proposal first: %s waits for it and declines it with the others', async (by) => {
        const i = await granted();
        const names = roundNames('t2252', 'propose', 'end');
        const notified: string[] = [];
        const first = side(a, names.propose, true);
        const proposing = propose(first.db, i, notified);
        await first.entered;
        const ending = ends[by](side(b, names.end).db, i);
        const waited = await waits('%update agent.grant set status%', names.end, names.propose);
        first.release();
        const id = await proposing;
        await ending;
        expect(waited).toBe(true);
        expect(notified).toEqual([id]);
        const rows = await rowsOf(i.grantId);
        expect(rows.map((r) => r.id)).toContain(id);
        expect(rows.map((r) => r.status)).toEqual(['rejected', 'rejected']);
        expect(await grantStatus(i.grantId)).toBe('revoked');
      }, 20_000);

      it.each(Object.keys(ends) as (keyof typeof ends)[])('%s first: the proposal waits for it and is refused, with no row and no notice', async (by) => {
        const i = await granted();
        const names = roundNames('t2252', 'end', 'propose');
        const notified: string[] = [];
        const first = parkedAfterDecline(names.end);
        const ending = ends[by](first.db, i);
        await first.entered;
        const proposing = propose(side(b, names.propose).db, i, notified);
        const waited = await waits('%from agent.grant where id = $1%for share%', names.propose, names.end);
        first.release();
        await ending;
        expect(await proposing).toBe('AGENT_NOT_ALLOWED');
        expect(waited).toBe(true);
        expect(notified).toEqual([]);
        expect(await rowsOf(i.grantId)).toEqual([{ id: i.id, status: 'rejected' }]);
      }, 20_000);
    });

    it('the approval first: the end waits for its transfer and leaves it to be finished as approved', async () => {
      const i = await granted();
      const names = roundNames('t2172', 'approve', 'end');
      const entered = deferred();
      const gate = deferred();
      const approving = approve(a, i, names.approve, async () => {
        entered.release();
        await gate.p;
      });
      await entered.p;
      const ending = end(side(b, names.end).db, i);
      const waited = await waits('%order by id for update%', names.end, names.approve);
      gate.release();
      expect(await ending).toBe(true);
      expect(await approving).toBe('approved');
      expect(waited).toBe(true);
      expect([await status(i.id), await grantStatus(i.grantId)]).toEqual(['approved', 'revoked']);
      expect(await transfers(i.id)).toBe(1);
    }, 20_000);
  });
});
