// TST-CRD-005 the worker hosts the card-authorization sweep (T-1459, REQ-CRD-005, REQ-LED-003): a `club` job (T-1463) on a 6-hour cycle, the port resolved WHEN the job
// runs, off with `ledger.projection` or `ledger.projection.cardAuthorizations`. The sweep body is ProjectionCardService.sweepCard (apps/api); these tests cover the hosting:
// the flags, one row per change across runs and one account's failure not stopping the others and a US-market account swept by this worker (the binding and overlap tests are T-1462, built below).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERDIEM_CARD_REF } from '@zuz/api/cards/per-diem-card';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { ensureAccount } from '@zuz/api/ledger/projection';
import { PROJECTION_CARD_FLAG } from '@zuz/api/ledger/projection-cards';
import { linkRef } from '@zuz/api/ops/external-ref';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { money, uuidv7 } from '@zuz/domain';
import { MemberCardError, MemberCardSimulator, type MemberCardAuthorization, type MemberCardPort } from '@zuz/ports';
import { ProjectionCardSweepJob } from './projection-card-sweep.ts';

const T0 = new Date('2026-12-01T12:00:00Z');
const NOW = new Date('2026-12-06T12:00:00Z');
const usd = (n: number) => money(BigInt(n), 'USD');

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(() => db.close());

let n = 0;
/** A market with `count` per-diem accounts, each with a card of its own chapter and one authorization made on T0; `down` names chapters whose reads fail like a 503. */
async function market(o: { projection?: boolean; cards?: boolean; bound?: boolean; accounts?: number; accountMarket?: 'IL' | 'US'; noCard?: boolean; gate?: Promise<void> } = {}) {
  const provider = `sweep-prov-${++n}`;
  const sim = new MemberCardSimulator();
  const reads: string[] = [];
  const down = new Set<string>();
  const factory = { calls: 0 };
  const port: MemberCardPort = {
    freezeCard: (r, k) => sim.freezeCard(r, k),
    unfreezeCard: (r, k) => sim.unfreezeCard(r, k),
    closeCard: (r, k) => sim.closeCard(r, k),
    reportLost: (r, k) => sim.reportLost(r, k),
    reportStolen: (r, k) => sim.reportStolen(r, k),
    cardStatus: (r) => sim.cardStatus(r),
    authorizations: (i) => {
      reads.push(i.cardRef);
      return (async function* (): AsyncGenerator<MemberCardAuthorization> {
        if (o.gate) await o.gate;
        if (down.has(i.cardRef)) throw new MemberCardError('PROVIDER_UNAVAILABLE', 'The card provider is not available');
        yield* sim.authorizations(i);
      })();
    },
  };
  const accounts: { accountId: string; cardRef: string; auth: string }[] = [];
  for (let k = 0; k < (o.accounts ?? 1); k++) {
    const chapter = `ch-sweep-${n}-${k}`;
    const cardRef = sim.addCard(chapter);
    const subjectId = uuidv7(T0);
    if (!o.noCard) await linkRef(db, { entityType: PERDIEM_CARD_REF, entityId: subjectId, provider, externalId: cardRef });
    const accountId = await ensureAccount(db, { kind: 'per_diem', subjectId, accountRef: `d:${chapter}:1`, provider, currency: 'USD', market: o.accountMarket ?? 'US', now: T0 });
    accounts.push({ accountId, cardRef, auth: sim.authorize(cardRef, usd(1000 + k), { at: T0.toISOString() }) });
  }
  const flags = new StaticFlags(undefined, { 'ledger.projection': o.projection ?? true, [PROJECTION_CARD_FLAG]: o.cards ?? true });
  const job = new ProjectionCardSweepJob({
    db,
    flags,
    port: () => ((factory.calls += 1), o.bound === false ? undefined : port),
    provider: () => provider,
    clock: () => NOW,
  });
  const rowsOf = async (accountId: string) => (await db.query<{ status: string; seq: number }>('select status, seq from ledger.projection_authorization where account_id = $1 order by seq', [accountId])).rows.map((r) => `${r.seq}:${r.status}`);
  return { sim, job, accounts, reads, down, factory, rowsOf };
}

describe('ProjectionCardSweepJob', () => {
  it('W1 a capture days after the authorization is recorded for every account; a second run adds nothing', async () => {
    const m = await market({ accounts: 2 });
    expect(await m.job.run()).toMatchObject({ accounts: 2, posted: 2, unavailable: 0, rejected: 0, errors: 0 });
    for (const a of m.accounts) m.sim.complete(a.auth);
    expect(await m.job.run()).toMatchObject({ accounts: 2, posted: 2 });
    expect(await m.job.run()).toMatchObject({ accounts: 2, posted: 0 });
    for (const a of m.accounts) expect(await m.rowsOf(a.accountId)).toEqual(['1:authorized', '2:completed']);
  });

  it('W2 either flag off: skipped, and the port is never resolved or read', async () => {
    for (const o of [{ projection: false }, { cards: false }]) {
      const m = await market(o);
      expect(await m.job.run()).toEqual({ skipped: 'flag_off' });
      expect(m.factory.calls).toBe(0);
      expect(m.reads).toEqual([]);
    }
  });

  it('W4 one account unavailable: the others are still swept and it is counted, with no id in the answer', async () => {
    const m = await market({ accounts: 3 });
    m.down.add(m.accounts[1]!.cardRef);
    const r = await m.job.run();
    expect(r).toMatchObject({ accounts: 3, posted: 2, unavailable: 1, errors: 0 });
    expect(JSON.stringify(r)).not.toMatch(/ch-sweep|sweep-prov|[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(await m.rowsOf(m.accounts[1]!.accountId)).toEqual([]);
    expect(await m.rowsOf(m.accounts[2]!.accountId)).toEqual(['1:authorized']);
  });

  it('W5 a US-market account (every per-diem account is, and prod runs only the IL worker) is swept: there is no market filter', async () => {
    const m = await market({ accountMarket: 'US' });
    expect(await m.job.run()).toMatchObject({ accounts: 1, posted: 1 });
    expect(await m.rowsOf(m.accounts[0]!.accountId)).toEqual(['1:authorized']);
  });

  it('W3 no member-card binding: zeros and no throw; an account with no stored card ref is skipped with no port read', async () => {
    const unbound = await market({ bound: false });
    expect(await unbound.job.run()).toEqual({ accounts: 0, posted: 0, unavailable: 0, rejected: 0, errors: 0, errorClasses: [] });
    expect(unbound.factory.calls).toBe(1);
    expect(unbound.reads).toEqual([]);
    const noRef = await market({ noCard: true });
    expect(await noRef.job.run()).toMatchObject({ accounts: 0, posted: 0, errors: 0 });
    expect(noRef.reads).toEqual([]);
    expect(await noRef.rowsOf(noRef.accounts[0]!.accountId)).toEqual([]);
  });

  it('W6 a second run() while one is going answers skipped running, and the next run works', async () => {
    let open!: () => void;
    const m = await market({ gate: new Promise<void>((r) => (open = r)) });
    const first = m.job.run();
    for (let k = 0; k < 200 && m.reads.length === 0; k++) await new Promise((r) => setTimeout(r, 5));
    expect(m.reads.length).toBeGreaterThan(0);
    expect(await m.job.run()).toEqual({ skipped: 'running' });
    open();
    expect(await first).toMatchObject({ accounts: 1, posted: 1 });
    expect(await m.job.run()).toMatchObject({ accounts: 1, posted: 0 });
  });
});
