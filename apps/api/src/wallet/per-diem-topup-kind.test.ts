// TST-WAL-016 (T-2085): the transfer kind `topup`. Over PGlite and the MemberAccountSimulator: the database takes the kind and still refuses an unknown one,
// the one-leg driver settles a leg of it, and no sweep that reads allowances or loads selects it. Money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { ALLOWANCE_ATTEMPT_STALE_MS } from '../institutions/allowance/activities.ts';
import { orphanBlockedKey, sweepOrphanLedgerLegs, sweepOrphanLegs } from '../institutions/allowance/orphan-legs.ts';
import { transferKey, workflowId } from '../institutions/allowance/workflow.ts';
import { refOf } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { seedTransfer } from '../test-seed.ts';
import { TransferService, type TransferKind } from '../transfers/service.ts';
import { LoadService } from './loads.ts';
import { legMemo, PAYMENT_REF, PerDiemLeg } from './per-diem-leg.ts';

const NOW = new Date('2026-12-28T09:00:00Z');
const OLD = new Date(NOW.getTime() - 2 * ALLOWANCE_ATTEMPT_STALE_MS);
const PROVIDER = 'simulator';
const usd = (minor: bigint) => money(minor, 'USD');

let db: TestDatabase;
let transfers: TransferService;
beforeAll(async () => {
  db = await createTestDatabase();
  transfers = new TransferService(db);
}, 60_000);
afterAll(() => db.close());

const journals = async () => (await db.query<{ n: number }>('select count(*)::int as n from ledger.journal')).rows[0]!.n;
const stateOf = async (key: string) => (await transfers.byKey(key))?.state;

describe('the transfer kind topup (T-2085, TST-WAL-016)', () => {
  it('K1: a topup is created, submitted and settled with no journal', async () => {
    const before = await journals();
    const key = `topup:${uuidv7(NOW)}:1`;
    const t = await transfers.create({ idempotencyKey: key, kind: 'topup', toPartyId: uuidv7(NOW), amount: usd(2_500n) }, NOW);
    await transfers.apply(t.id, 'submit', NOW);
    await transfers.apply(t.id, 'settle', NOW);
    const end = (await transfers.byKey(key))!;
    expect(end).toMatchObject({ kind: 'topup', state: 'settled' });
    expect(end.amount).toEqual(usd(2_500n));
    expect(end.journalId).toBeUndefined();
    expect(await journals()).toBe(before);
  });

  it('K1: the database refuses an unknown kind and keeps every kind it took before', async () => {
    const seed = (kind: string) => seedTransfer(db, { id: uuidv7(), kind, state: 'settled', market: 'IL', at: OLD });
    for (const kind of ['top_up', 'TOPUP', '']) await expect(seed(kind), kind).rejects.toThrow('transfer_kind_check');
    const kinds: readonly TransferKind[] = ['p2p', 'load', 'payout', 'fx', 'allowance', 'addon', 'refund', 'fee', 'deposit', 'topup'];
    for (const kind of kinds) await expect(seed(kind), kind).resolves.toBeDefined();
  });

  it('K2: a PerDiemLeg of kind topup settles, and a replay calls move once in total', async () => {
    const calls: { input: MoveInput; key: string }[] = [];
    class SpySim extends MemberAccountSimulator {
      override async move(input: MoveInput, key: string): Promise<MoveResult> {
        calls.push({ input, key });
        return super.move(input, key);
      }
    }
    const sim = new SpySim();
    const home = 'h:topupchap1';
    const opened = await sim.openAccount({ subjectId: uuidv7(NOW), homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: '+14155571001' } }, 'open-topup-0001');
    if (!('accountRef' in opened)) throw new Error('no account');
    sim.fundHome(home, usd(10_000n));
    const key = `topup:${uuidv7(NOW)}:1`;
    const party = uuidv7(NOW);
    const before = await journals();
    const run = () =>
      new PerDiemLeg({
        db,
        transfers,
        provider: PROVIDER,
        port: async () => sim,
        key,
        kind: 'topup',
        memo: legMemo(key),
        note: 'topup-test',
        amount: usd(2_500n),
        toPartyId: party,
        refs: async () => ({ fromRef: home, toRef: opened.accountRef }),
        stuck: async (why) => {
          throw new Error(`unexpected stuck: ${why}`);
        },
        now: NOW,
      }).run();
    expect((await run()).state).toBe('settled');
    expect((await run()).state).toBe('settled');
    expect(calls).toEqual([{ input: { fromRef: home, toRef: opened.accountRef, amount: usd(2_500n), memo: key }, key }]);
    expect((await sim.account(opened.accountRef)).balance.minor).toBe(2_500n);
    const t = (await transfers.byKey(key))!;
    expect(t).toMatchObject({ kind: 'topup', state: 'settled', toPartyId: party });
    expect(await refOf(db, PAYMENT_REF, t.id, PROVIDER)).toBeDefined();
    expect(await journals()).toBe(before);
  });

  // Each case seeds a topup in the very shape its sweep selects, next to a row of the sweep's own kind: only the kind tells them apart.
  describe('K3: a stale topup is selected by no allowance or load sweep', () => {
    const submitted = async (kind: TransferKind, key: string, note?: string) => {
      const t = await transfers.create({ idempotencyKey: key, kind, toPartyId: uuidv7(NOW), amount: usd(2_500n), ...(note ? { note } : {}) }, OLD);
      await transfers.apply(t.id, 'submit', OLD);
      return t.id;
    };

    it('sweepOrphanLegs', async () => {
      const note = `pda1:${uuidv7(NOW)}:h=0123456789abcdef`;
      const [topup, allowance] = [`topup:${uuidv7(NOW)}:1`, `allowance-malformed:${uuidv7(NOW)}`];
      await submitted('topup', topup, note);
      await submitted('allowance', allowance, note);
      expect(await sweepOrphanLegs({ db }, NOW)).toEqual({ recorded: 0, blocked: 1 });
      const cases = await db.query<{ dedupe_key: string }>('select dedupe_key from ops.case where dedupe_key = any($1::text[])', [[topup, allowance].map(orphanBlockedKey)]);
      expect(cases.rows.map((c) => c.dedupe_key)).toEqual([orphanBlockedKey(allowance)]);
      expect(await stateOf(topup)).toBe('submitted');
    });

    it('sweepOrphanLedgerLegs', async () => {
      const [institution, schedule, runDate] = [uuidv7(NOW), uuidv7(), '2026-12-28'];
      const wf = workflowId(schedule, runDate);
      await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institution]);
      await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, created_by) values ($1, $2, 'Weekly', 2500, 'USD', 'weekly', $3)`, [schedule, institution, uuidv7()]);
      await db.query(`insert into org.allowance_run (workflow_id, schedule_id, run_date, status, member_count, total_minor, currency) values ($1, $2, $3, 'failed', 2, 5000, 'USD')`, [wf, schedule, runDate]);
      const [topup, allowance] = [transferKey(wf, uuidv7()), transferKey(wf, uuidv7())];
      await submitted('topup', topup);
      await submitted('allowance', allowance);
      expect(await sweepOrphanLedgerLegs({ db }, NOW)).toEqual({ recorded: 1 });
      expect(await stateOf(allowance)).toBe('failed');
      expect(await stateOf(topup)).toBe('submitted');
    });

    it('LoadService.stale', async () => {
      // `stale` reads the database, the transfers and the provider name only.
      const loads = new LoadService({ db, transfers, provider: PROVIDER } as unknown as ConstructorParameters<typeof LoadService>[0]);
      const [topup, load] = [await submitted('topup', `topup:${uuidv7(NOW)}:1`), await submitted('load', `load-${uuidv7(NOW)}`)];
      const ids = (await loads.stale(NOW, 60_000, 1000)).map((t) => t.id);
      expect(ids).toContain(load);
      expect(ids).not.toContain(topup);
    });
  });
});
