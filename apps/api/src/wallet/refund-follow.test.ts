// The worker follows the refunds of loads (T-2014, REQ-WAL-005, REQ-LED-001). TST-WAL-005: a refund of a closing account, or of a closed member's load,
// that stopped part way is brought to its end by the sweep alone: one refund at the provider, one settle or one return, and the account closes when its
// last purse reads zero. One that asking does not end is put in front of a person once. Two runs that overlap are in refund-follow.pg.test.ts.
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { money, Secret, uuidv7 } from '@zuz/domain';
import { fixedClock, FundingError, MemberAccountError, MemberAccountSimulator, type AdvanceableClock, type MemberAccountView } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { LedgerCorrections } from '../approvals/ledger-correction.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { openCase } from '../ops/cases.ts';
import { linkRef, refOf } from '../ops/external-ref.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { settleKey } from '../transfers/journal-keys.ts';
import { ClosureService, refundKey } from './closure.ts';
import { closedCaseKey, closedKey, closedRefundCaseKey, closedRefundKey, CLOSED_CASE, CLOSED_REFUND_FAILED_CASE, pendingClosedRefunds } from './load-closed.ts';
import { runLoad } from './loads.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { MEMBER_CLOSED } from './member-closed.ts';
import { followRefunds, type FollowDeps } from './refund-follow.ts';
import { approvalsAsGiven } from '../test-approvals.ts';

const NOW = new Date('2026-11-02T09:00:00Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const later = (ms: number) => new Date(NOW.getTime() + ms);

/** The bank of the per-diem accounts, with a switch for an outage. */
class Bank extends MemberAccountSimulator {
  down = false;
  override async account(ref: string): Promise<MemberAccountView> {
    if (this.down) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'bank is down');
    return super.account(ref);
  }
}

let db: TestDatabase;
let app: App;
let off: App;
let host: SimulatorHost;
let institutionId: string;
const bank = new Bank(fixedClock(NOW.toISOString()));
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
let seq = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  host = new SimulatorHost(fixedClock(NOW.toISOString()) as AdvanceableClock);
  host.registry.register('member-account', 'simulator', () => bank);
  host.registry.bind({ capability: 'member-account', market: 'US', provider: 'simulator', mode: 'sandbox' });
  const signingKey = await generateSigningKey();
  const build = (wallet: boolean) => approvalsAsGiven(createApp({ db, registry: host.registry, market: 'US', signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'wallet.enabled': wallet }), pii, identity: new PostgresIdentityRepository(db, pii) }));
  app = build(true);
  off = build(false);
  institutionId = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [institutionId]);
}, 60_000);
afterAll(async () => db.close());
// Each test follows its own refunds only.
beforeEach(async () => void (await db.query(`update ops.transfer set state = 'cancelled' where kind = 'refund' and state in ('created', 'submitted')`)));
afterEach(() => void vi.restoreAllMocks());

const s = () => app.services;
const funding = () => host.simulators.funding;
const deps = (a: App = app, over: Partial<FollowDeps> = {}): FollowDeps => ({ ...a.services.loads.closedRefundDeps, port: funding(), closure: a.services.closure, ...over });
const sweep = (at: Date, limit?: number, d = deps()) => followRefunds(d, at, limit);
/** The same services where another provider is bound to `funding`. */
const elsewhere = () => {
  const closure = new ClosureService({ ...(s().closure as unknown as { d: ConstructorParameters<typeof ClosureService>[0] }).d, provider: 'other' });
  return { closure, deps: deps(app, { provider: 'other', closure }) };
};

async function member() {
  const party = uuidv7(NOW);
  seq += 1;
  await s().identity.createUser({ partyId: party, phone: `+1212557${String(1000 + seq)}`, status: 'active', roles: [], createdAt: NOW.toISOString() });
  const input = (minor: bigint, pm: string) => ({ payerPartyId: party, memberPartyId: party, method: 'card' as const, amount: money(minor, 'USD'), paymentMethodId: pm });
  return {
    party,
    input,
    load: async (minor: bigint, pm = 'pm_ok') => {
      seq += 1;
      const { transfer } = await runLoad(s().loads, input(minor, pm), `t2014-load-${seq}`, NOW);
      return { id: transfer.id, workflow: transfer.idempotencyKey, key: refundKey(party, transfer.id), vendor: (await s().loads.vendorLoadOf(transfer.id))! };
    },
    close: (at = NOW) => s().closure.close(party, at),
    purse: async () => {
      const p = (await s().accounts.purses(party)).find((x) => x.currency === 'USD')!;
      return [p.available.minor, p.holds.minor];
    },
    status: async () => (await s().identity.findUser(party))!.status,
    audits: async () => (await db.query(`select 1 from audit.entry where action = 'account.closed' and subject = $1`, [party])).rowCount,
    refunds: async () => (await db.query<{ key: string; state: string }>(`select idempotency_key as key, state from ops.transfer where kind = 'refund' and from_party_id = $1 order by idempotency_key`, [party])).rows.map((r) => [r.key, r.state]),
  };
}
type Member = Awaited<ReturnType<typeof member>>;
const refundOf = async (key: string) => (await s().transfers.byKey(key))!;
const vendorRefund = async (key: string) => (await refOf(db, 'refund', (await refundOf(key)).id, 'simulator'))!;
/** The journals of a refund, by the step after its key. */
const steps = async (key: string) =>
  (await db.query<{ step: string }>(`select substr(j.idempotency_key, length(t.idempotency_key) + 2) as step from ledger.journal j join ops.transfer t on t.id = j.transfer_id where t.idempotency_key = $1 order by j.id`, [key])).rows.map((r) => r.step);
const PAID = ['hold', 'settle'];
const BACK = ['hold', 'hold:reversal'];
const casesOf = async (transferId: string) =>
  (await db.query<{ kind: string; key: string; severity: string; status: string; payload: Record<string, unknown> }>(`select kind, dedupe_key as key, severity::text, status::text, payload from ops.case where payload->>'transferId' = $1 and kind = 'recon_break' order by opened_at, id`, [transferId])).rows;
const decide = (key: string) => db.query(`update ops.case set status = 'resolved', resolved_at = $2, resolution = 'looked up' where dedupe_key = $1`, [key, NOW]);
const correct = async (journalKey: string): Promise<string> => {
  const id = (await db.query<{ id: string }>('select id from ledger.journal where idempotency_key = $1', [journalKey])).rows[0]!.id;
  const corrections = new LedgerCorrections(db, s().approvals, s().ledger, s().audit);
  const by = () => ({ partyId: uuidv7(), role: 'finance' });
  const { id: approval } = await corrections.propose({ journalId: id, reason: 'booked twice', idempotencyKey: `t2014-corr-${(seq += 1)}` }, by(), NOW);
  await corrections.approve(approval, by(), NOW);
  return (await corrections.approve(approval, by(), NOW)).reversal!.journalId;
};
const hold = (m: Member, until: Date) => s().identity.setRestriction(m.party, until.toISOString(), 'otp_recovery');

const stopped = new Error('the process stopped');
/** Runs `real`, then stops there, the first time the arguments match. */
function stopAfter<T extends object, K extends keyof T & string>(on: T, method: K, when: (...args: unknown[]) => boolean): () => void {
  const real = (on[method] as (...a: unknown[]) => Promise<unknown>).bind(on);
  let done = false;
  const spy = vi.spyOn(on as Record<string, (...a: unknown[]) => Promise<unknown>>, method).mockImplementation(async (...a) => {
    const out = await real(...a);
    if (done || !when(...a)) return out;
    done = true;
    throw stopped;
  });
  return () => {
    spy.mockRestore();
    expect(done, `the run reached ${method}`).toBe(true);
  };
}
/** The member's Close stops right after `stop`'s step. */
async function closeStops(m: Member, stop: () => () => void): Promise<void> {
  const reached = stop();
  await expect(m.close()).rejects.toBe(stopped);
  reached();
}
const applied = (event: string) => (...a: unknown[]) => a[1] === event;
const posted = (step: string) => (...a: unknown[]) => (a[0] as { idempotencyKey: string }).idempotencyKey.endsWith(step);
const linked = (...a: unknown[]) => /insert into ops\.external_ref/.test(String(a[0])) && (a[1] as unknown[])[0] === 'refund';
const afterCreate = () => stopAfter(s().transfers, 'create', () => true);
const afterSubmit = () => stopAfter(s().transfers, 'apply', applied('submit'));
const down = () => new FundingError('PROVIDER_UNAVAILABLE', 'down');

/** A member whose closure refund stands `created`, or `submitted` with no reference. */
async function stuck(state: 'created' | 'submitted', pm = 'pm_ok') {
  const m = await member();
  const l = await m.load(3_000n, pm);
  await closeStops(m, state === 'created' ? afterCreate : afterSubmit);
  expect((await refundOf(l.key)).state).toBe(state);
  return { m, l, id: (await refundOf(l.key)).id };
}

describe('TST-WAL-005: the worker follows a closure refund (T-2014)', () => {
  const PATHS: [string, 'pm_ok' | 'pm_norefund', () => () => void][] = [
    ['the create', 'pm_ok', afterCreate],
    ['the set-aside', 'pm_ok', () => stopAfter(s().ledger, 'postNoOverdraft', posted(':hold'))],
    ['the submit', 'pm_ok', afterSubmit],
    ["the provider's answer", 'pm_ok', () => stopAfter(funding(), 'refund', () => true)],
    ['its reference', 'pm_ok', () => stopAfter(db, 'query', linked)],
    ['the settle journal', 'pm_ok', () => stopAfter(s().ledger, 'post', posted(':settle'))],
    ["the provider's refusal", 'pm_norefund', () => stopAfter(funding(), 'refund', () => true)],
    ['the return', 'pm_norefund', () => stopAfter(s().ledger, 'post', posted(':hold:reversal'))],
  ];
  it.each(PATHS)('stopped after %s (%s), the sweep alone ends it', async (_step, pm, stop) => {
    const m = await member();
    const l = await m.load(3_000n, pm);
    await closeStops(m, stop);
    const paid = pm === 'pm_ok';
    expect(await sweep(later(10 * MINUTE))).toEqual({ taken: 1, settled: paid ? 1 : 0, failed: paid ? 0 : 1, cancelled: 0, open: 0, cases: 0, outage: false, errors: [] });
    expect(funding().refundCount(l.vendor)).toBe(1);
    expect(await steps(l.key)).toEqual(paid ? PAID : BACK);
    expect(await m.purse()).toEqual([paid ? 0n : 3_000n, 0n]);
    expect([await m.status(), await m.audits()]).toEqual(paid ? ['closed', 1] : ['active', 0]);
    // The next runs find nothing to follow, and begin nothing.
    expect(await sweep(later(DAY))).toMatchObject({ taken: 0 });
    expect(await m.refunds()).toEqual([[l.key, paid ? 'settled' : 'failed']]);
  });

  it('a refund under a numbered key', async () => {
    const m = await member();
    const l = await m.load(3_000n);
    const first = await s().transfers.create({ idempotencyKey: l.key, kind: 'refund', fromPartyId: m.party, amount: money(3_000n, 'USD') }, NOW);
    await s().transfers.apply(first.id, 'cancel', NOW);
    await closeStops(m, afterCreate);
    expect(await sweep(later(10 * MINUTE))).toMatchObject({ settled: 1 });
    expect(await m.refunds()).toEqual([[l.key, 'cancelled'], [`${l.key}:2`, 'settled']]);
    expect([await steps(`${l.key}:2`), funding().refundCount(l.vendor), await m.status()]).toEqual([PAID, 1, 'closed']);
  });

  it('a load corrected since: the refund ends cancelled with its set-aside back, and the sweep refunds no other load', async () => {
    const m = await member();
    await m.load(3_000n);
    const l = await m.load(2_000n);
    await correct(settleKey(l.workflow));
    const t = await s().transfers.create({ idempotencyKey: l.key, kind: 'refund', fromPartyId: m.party, amount: money(2_000n, 'USD') }, NOW);
    const ask = vi.spyOn(funding(), 'refund');
    expect(await sweep(later(10 * MINUTE))).toMatchObject({ taken: 1, cancelled: 1, errors: [] });
    expect((await s().transfers.history(t.id)).map((e) => e.to)).toEqual(['created', 'cancelled']);
    expect(await steps(l.key)).toEqual(BACK);
    expect(ask).not.toHaveBeenCalled();
    expect([await m.purse(), await m.status(), await m.refunds()]).toEqual([[3_000n, 0n], 'active', [[l.key, 'cancelled']]]);
  });

  it('with wallet.enabled off the same', async () => {
    const { m, l } = await stuck('created');
    expect(await off.services.flags.isOn('wallet.enabled')).toBe(false);
    expect(await sweep(later(10 * MINUTE), undefined, deps(off))).toMatchObject({ settled: 1, errors: [] });
    expect([await steps(l.key), funding().refundCount(l.vendor), await m.status()]).toEqual([PAID, 1, 'closed']);
  });

  describe('the closing', () => {
    it('a second refund still under way leaves the account open; its end closes it', async () => {
      const m = await member();
      const slow = await m.load(4_500n, 'pm_slowrefund');
      const l = await m.load(1_000n);
      await closeStops(m, afterCreate);
      expect((await m.refunds()).map((r) => r[0])).toEqual([l.key]);
      // Another Close began the refund of the older load, and stopped there too.
      await s().transfers.create({ idempotencyKey: slow.key, kind: 'refund', fromPartyId: m.party, amount: money(4_500n, 'USD') }, NOW);
      expect(await sweep(later(10 * MINUTE))).toMatchObject({ taken: 2, settled: 1, open: 1, errors: [] });
      expect([await m.status(), await m.purse()]).toEqual(['active', [0n, 4_500n]]);
      funding().settleRefund(await vendorRefund(slow.key));
      expect(await sweep(later(20 * MINUTE))).toMatchObject({ taken: 1, settled: 1 });
      expect([await m.status(), await m.audits(), await m.purse()]).toEqual(['closed', 1, [0n, 0n]]);
    });

    it('new money in the purse leaves the account open, and the sweep begins no refund of it', async () => {
      const { m, l } = await stuck('submitted');
      await m.load(700n);
      expect(await sweep(later(10 * MINUTE))).toMatchObject({ settled: 1, errors: [] });
      expect([await m.status(), await m.purse(), await m.refunds()]).toEqual(['active', [700n, 0n], [[l.key, 'settled']]]);
      expect(await sweep(later(DAY))).toMatchObject({ taken: 0 });
      expect(await m.close()).toMatchObject({ state: 'closed' });
    });

    /** An enrolment with an account open at the bank. */
    async function perDiem(m: Member): Promise<string> {
      const id = uuidv7(NOW);
      await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, institutionId, m.party]);
      const opened = await bank.openAccount({ subjectId: id, homeRef: 'h:chap1', owner: { firstName: 'Noa', lastName: 'Example', email: `noa${seq}@example.test`, mobile: `+97250126${String(1000 + seq)}` } }, `open-${id}`);
      if (!('accountRef' in opened)) throw new Error('owner rejected');
      await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: 'simulator', externalId: opened.accountRef });
      return opened.accountRef;
    }

    it('an open per-diem account leaves the account open', async () => {
      const { m, l } = await stuck('submitted');
      await perDiem(m);
      expect(await sweep(later(10 * MINUTE))).toMatchObject({ settled: 1, errors: [] });
      expect([await m.status(), await steps(l.key)]).toEqual(['active', PAID]);
    });

    it('an outage of the closing step: the refund is settled, the account open, and the next Close closes it', async () => {
      const { m, id } = await stuck('submitted');
      bank.setStatus(await perDiem(m), 'closed');
      bank.down = true;
      try {
        expect(await sweep(later(10 * MINUTE))).toMatchObject({ settled: 1, cases: 0, errors: [{ transferId: id, code: 'PROVIDER_UNAVAILABLE' }] });
      } finally {
        bank.down = false;
      }
      expect(await m.status()).toBe('active');
      expect(await m.close()).toMatchObject({ state: 'closed' });
      expect(await m.audits()).toBe(1);
    });

    const setAside = () => stopAfter(s().ledger, 'postNoOverdraft', posted(':hold'));
    it.each([['the create', afterCreate, [], []], ['the set-aside', setAside, ['hold'], BACK]] as const)('a created refund of before a recovery, stopped after %s: it waits while the hold lasts, with no case, then ends cancelled with its set-aside back, and the member closes anew', async (_step, stop, before, after) => {
      const m = await member();
      const l = await m.load(3_000n);
      await closeStops(m, stop);
      const { id } = await refundOf(l.key);
      await hold(m, later(30 * HOUR));
      const ask = vi.spyOn(funding(), 'refund');
      for (const at of [10 * MINUTE, 25 * HOUR]) expect(await sweep(later(at))).toMatchObject({ taken: 1, open: 1, cases: 0, errors: [] });
      expect([(await refundOf(l.key)).state, await steps(l.key)]).toEqual(['created', before]);
      expect(await sweep(later(30 * HOUR))).toMatchObject({ taken: 1, cancelled: 1, errors: [] });
      expect([(await refundOf(l.key)).state, await steps(l.key), await casesOf(id)]).toEqual(['cancelled', after, []]);
      expect([await m.purse(), await m.status(), await m.audits()]).toEqual([[3_000n, 0n], 'active', 0]);
      expect(await sweep(later(40 * HOUR))).toMatchObject({ taken: 0 });
      expect(ask).not.toHaveBeenCalled();
      expect(await m.close(later(40 * HOUR))).toMatchObject({ state: 'closed' });
      expect([await m.refunds(), funding().refundCount(l.vendor)]).toEqual([[[l.key, 'cancelled'], [`${l.key}:2`, 'settled']], 1]);
    });

    it('a created refund of before a recovery ends cancelled whichever provider is bound', async () => {
      const { m, l } = await stuck('created');
      await hold(m, later(HOUR));
      expect(await sweep(later(2 * HOUR), undefined, elsewhere().deps)).toMatchObject({ cancelled: 1, errors: [] });
      expect([await steps(l.key), await m.status()]).toEqual([[], 'active']);
    });

    it.each([['while the hold lasts', 10 * MINUTE], ['after the hold', 31 * HOUR]])('a submitted refund of before a recovery, %s: it settles and the account stays open; the next Close closes it', async (_when, at) => {
      const { m, l } = await stuck('submitted');
      await hold(m, later(30 * HOUR));
      expect(await sweep(later(at))).toMatchObject({ settled: 1, errors: [] });
      expect([await steps(l.key), await m.purse(), await m.status()]).toEqual([PAID, [0n, 0n], 'active']);
      expect(await sweep(later(40 * HOUR))).toMatchObject({ taken: 0 });
      expect(await m.status()).toBe('active');
      expect(await m.close(later(40 * HOUR))).toMatchObject({ state: 'closed' });
    });

    it.each(['created', 'submitted'] as const)('a %s refund of a Close after a recovery is followed to the closing', async (state) => {
      const { m, l } = await stuck(state);
      await hold(m, NOW);
      expect(await sweep(later(10 * MINUTE))).toMatchObject({ settled: 1, errors: [] });
      expect([await steps(l.key), await m.status()]).toEqual([PAID, 'closed']);
    });

    it.each(['created', 'submitted'] as const)("the member's own Close after a recovery goes on with a %s refund and closes the account", async (state) => {
      const { m, l } = await stuck(state);
      await hold(m, later(30 * HOUR));
      expect(await m.close(later(31 * HOUR))).toMatchObject({ state: 'closed' });
      expect([await steps(l.key), await m.refunds(), funding().refundCount(l.vendor)]).toEqual([PAID, [[l.key, 'settled']], 1]);
    });

    it('a recovery between the set-aside and the submit: the refund is not sent, waits with no case, and ends cancelled after the hold', async () => {
      const { m, l, id } = await stuck('created');
      const ask = vi.spyOn(funding(), 'refund');
      const real = s().ledger.postNoOverdraft.bind(s().ledger);
      const spy = vi.spyOn(s().ledger, 'postNoOverdraft').mockImplementation(async (...a) => {
        const journal = await real(...a);
        await hold(m, later(60 * HOUR));
        return journal;
      });
      expect(await sweep(later(30 * HOUR))).toMatchObject({ taken: 1, open: 1, cases: 0, errors: [] });
      spy.mockRestore();
      expect([(await refundOf(l.key)).state, await steps(l.key), await casesOf(id)]).toEqual(['created', ['hold'], []]);
      expect(await sweep(later(60 * HOUR))).toMatchObject({ cancelled: 1, errors: [] });
      expect([await steps(l.key), await m.purse(), await m.status()]).toEqual([BACK, [3_000n, 0n], 'active']);
      expect(ask).not.toHaveBeenCalled();
    });

    it.each([['while the hold lasts', HOUR], ['after the hold', 31 * HOUR]])("the member's read of a Close from before a recovery, %s: the refund settles on it and the account stays open; the member's Close closes it", async (_when, at) => {
      const m = await member();
      const l = await m.load(3_000n);
      await closeStops(m, () => stopAfter(db, 'query', linked));
      await hold(m, later(30 * HOUR));
      expect(await s().closure.status(m.party, later(at))).toMatchObject({ state: 'open', refunds: [{ state: 'settled' }] });
      expect([await steps(l.key), await m.purse(), await m.status(), await m.audits()]).toEqual([PAID, [0n, 0n], 'active', 0]);
      expect(await s().closure.status(m.party, later(40 * HOUR))).toMatchObject({ state: 'open' });
      expect(await m.close(later(40 * HOUR))).toMatchObject({ state: 'closed' });
      expect([await m.status(), await m.audits(), funding().refundCount(l.vendor)]).toEqual(['closed', 1, 1]);
    });

    it.each(['the worker', 'the read'] as const)("a refund sent before a recovery that settles after the member's new Close, by %s: the account stays open, and the member closes once more", async (who) => {
      const m = await member();
      const l = await m.load(3_000n, 'pm_slowrefund');
      expect(await m.close()).toMatchObject({ state: 'refunding' });
      await hold(m, later(30 * HOUR));
      expect(await m.close(later(31 * HOUR))).toMatchObject({ state: 'refunding' });
      funding().settleRefund(await vendorRefund(l.key));
      if (who === 'the worker') expect(await sweep(later(32 * HOUR))).toMatchObject({ settled: 1, errors: [] });
      else expect(await s().closure.status(m.party, later(32 * HOUR))).toMatchObject({ state: 'open', refunds: [{ state: 'settled' }] });
      expect([await steps(l.key), await m.purse(), await m.status(), await m.audits()]).toEqual([PAID, [0n, 0n], 'active', 0]);
      expect(await m.close(later(33 * HOUR))).toMatchObject({ state: 'closed' });
      expect([await m.audits(), funding().refundCount(l.vendor)]).toEqual([1, 1]);
    });

    it("the member's read of a Close after a recovery closes the account when its refund settles, as the member's own closing", async () => {
      const m = await member();
      await m.load(3_000n);
      await closeStops(m, () => stopAfter(db, 'query', linked));
      await hold(m, NOW);
      expect(await s().closure.status(m.party, later(HOUR))).toMatchObject({ state: 'closed' });
      expect((await db.query<{ reason: string }>(`select reason from audit.entry where action = 'account.closed' and subject = $1`, [m.party])).rows).toEqual([{ reason: 'member closed the account (REQ-WAL-005)' }]);
    });

    it.each([['while the hold lasts', HOUR], ['after the hold', 31 * HOUR]])("the member's read, %s, does not send a created refund: it answers that the refund is under way", async (_when, at) => {
      const { m, l } = await stuck('created');
      await hold(m, later(30 * HOUR));
      const ask = vi.spyOn(funding(), 'refund');
      expect(await s().closure.status(m.party, later(at))).toMatchObject({ state: 'refunding' });
      expect(ask).not.toHaveBeenCalled();
      expect([(await refundOf(l.key)).state, await steps(l.key), await m.status()]).toEqual(['created', [], 'active']);
    });

    it('the audit entry says who finished the closing: the worker what the member asked for, or the member', async () => {
      const reasonOf = async (m: Member) => (await db.query<{ actor_role: string; reason: string }>(`select actor_role, reason from audit.entry where action = 'account.closed' and subject = $1`, [m.party])).rows;
      const { m } = await stuck('created');
      await sweep(later(10 * MINUTE));
      expect(await reasonOf(m)).toEqual([{ actor_role: 'member', reason: 'the worker finished the closing that the member asked for (REQ-WAL-005)' }]);
      const own = await member();
      await own.load(3_000n);
      await own.close();
      expect(await reasonOf(own)).toEqual([{ actor_role: 'member', reason: 'member closed the account (REQ-WAL-005)' }]);
    });

    it('a recovery hold that begins while the provider is asked: the refund settles and the account stays open', async () => {
      const { m, l } = await stuck('submitted');
      const real = funding().refund.bind(funding());
      vi.spyOn(funding(), 'refund').mockImplementation(async (...a) => {
        await hold(m, later(30 * HOUR));
        return real(...a);
      });
      expect(await sweep(later(10 * MINUTE))).toMatchObject({ settled: 1, errors: [] });
      expect([await steps(l.key), await m.status()]).toEqual([PAID, 'active']);
    });
  });

  describe('the pace', () => {
    it('nothing at 9 minutes, a try at 10', async () => {
      const { m } = await stuck('created');
      expect(await sweep(later(9 * MINUTE))).toMatchObject({ taken: 0 });
      expect(await sweep(later(10 * MINUTE))).toMatchObject({ taken: 1, settled: 1 });
      expect(await m.status()).toBe('closed');
    });

    it('every 10 minutes in the first hour, hourly after it', async () => {
      await stuck('submitted');
      vi.spyOn(funding(), 'refund').mockRejectedValue(down());
      const tried: number[] = [];
      for (let min = 1; min <= 240; min += 1) if ((await sweep(later(min * MINUTE))).taken) tried.push(min);
      expect(tried).toEqual([10, 20, 30, 40, 50, 110, 170, 230]);
    });

    it('with a limit of 2 and three stuck refunds the third is taken next, then the one asked longest ago', async () => {
      const ids = [(await stuck('submitted')).id, (await stuck('submitted')).id, (await stuck('submitted')).id];
      vi.spyOn(funding(), 'refund').mockRejectedValue(down());
      const taken = async (min: number) => (await sweep(later(min * MINUTE), 2)).errors.map((e) => e.transferId);
      // Oldest first among those never asked: the refunds were made at one instant, so by id.
      const [a, b, c] = [...ids].sort() as [string, string, string];
      expect(await taken(10)).toEqual([a, b]);
      expect(await taken(11)).toEqual([c]);
      expect(await taken(21)).toEqual([a, b]);
      // All three are due: c was asked longest ago.
      expect(await taken(32)).toEqual([c, a]);
      expect(await taken(33)).toEqual([b]);
    });

    it('one that throws does not stop the next, and goes behind it', async () => {
      const refunds = [await stuck('submitted'), await stuck('submitted')].sort((x, y) => (x.id < y.id ? -1 : 1));
      vi.spyOn(funding(), 'refund').mockRejectedValueOnce(new Error('+12125550000 is not to be logged'));
      expect(await sweep(later(10 * MINUTE))).toEqual({ taken: 2, settled: 1, failed: 0, cancelled: 0, open: 1, cases: 0, outage: false, errors: [{ transferId: refunds[0]!.id, code: 'ERROR' }] });
      expect([(await refundOf(refunds[0]!.l.key)).state, (await refundOf(refunds[1]!.l.key)).state]).toEqual(['submitted', 'settled']);
      expect(await sweep(later(19 * MINUTE))).toMatchObject({ taken: 0 });
      expect(await sweep(later(20 * MINUTE))).toMatchObject({ taken: 1, settled: 1 });
    });

    it('three outages in a row end the run; an answer between them does not count as one', async () => {
      for (let i = 0; i < 5; i += 1) await stuck('submitted');
      const ask = vi.spyOn(funding(), 'refund').mockRejectedValue(down());
      expect(await sweep(later(10 * MINUTE))).toMatchObject({ taken: 3, open: 3, outage: true });
      expect(ask).toHaveBeenCalledTimes(3);
      ask.mockReset();
      ask.mockRejectedValueOnce(down()).mockRejectedValueOnce(down()).mockRejectedValueOnce(new FundingError('DECLINED', 'no')).mockRejectedValue(down());
      // The two never asked come first, then the three of the last run.
      expect(await sweep(later(20 * MINUTE))).toMatchObject({ taken: 5, failed: 1, open: 4, outage: false });
    });

    it("another market's refund is not taken", async () => {
      const { id } = await stuck('submitted');
      const market = (to: string) => db.query('update ops.transfer set market = $2 where id = $1', [id, to]);
      await market('IL');
      expect(await sweep(later(DAY))).toMatchObject({ taken: 0 });
      await market('US');
      expect(await sweep(later(DAY))).toMatchObject({ taken: 1 });
    });
  });
});

describe("TST-WAL-005: a refund of a closed member's load whose load ended (T-2014)", () => {
  /** A load of a closed member, paid after the closing and refused up to `stop`; with `returned`, the provider then sent the load back. */
  async function refused(stop: 'create' | 'unsent' | 'lost', returned = true) {
    const m = await member();
    const key = `t2014-late-${(seq += 1)}`;
    const t = await s().loads.submit(await s().loads.begin(m.input(5_000n, 'pm_ok'), key, NOW), NOW);
    const vendor = await s().loads.pull(m.input(5_000n, 'pm_ok'), key);
    await s().loads.link(t, vendor);
    expect((await m.close()).state).toBe('closed');
    if (stop === 'lost') funding().loseNextRefundAnswer();
    const reached = stop === 'create' ? stopAfter(s().transfers, 'create', () => true) : undefined;
    const ask = stop === 'unsent' ? vi.spyOn(funding(), 'refund').mockRejectedValueOnce(down()) : undefined;
    await expect(s().loads.applyVendorLoad(vendor.loadId, NOW)).rejects.toThrow();
    reached?.();
    ask?.mockRestore();
    const refund = closedRefundKey(t.id);
    expect((await refundOf(refund)).state).toBe(stop === 'create' ? 'created' : 'submitted');
    if (returned) {
      const hook = funding().webhookFor(vendor.loadId, 'failed');
      const { load } = await funding().parseWebhook(hook.headers, hook.rawBody);
      await s().loads.applyVendorLoad(load.loadId, NOW);
      expect((await s().transfers.get(t.id))!.state).toBe('failed');
    }
    return { m, id: t.id, workflow: key, refund, refundId: (await refundOf(refund)).id, vendor: vendor.loadId };
  }
  const suspense = async (...ids: string[]) =>
    BigInt((await db.query<{ n: string }>(`select coalesce(sum(p.amount_minor), 0)::text as n from ledger.journal j join ledger.posting p on p.journal_id = j.id join ledger.account a on a.id = p.account_id where a.type::text = 'suspense' and j.transfer_id = any($1::uuid[])`, [ids])).rows[0]!.n);
  const refundCases = async (loadId: string) => (await db.query<{ status: string; severity: string; payload: Record<string, unknown> }>(`select status::text, severity::text, payload from ops.case where kind = $1 and dedupe_key = $2`, [CLOSED_REFUND_FAILED_CASE, closedRefundCaseKey(loadId)])).rows;

  it('its answer was lost and the load then returned: asked again under the same key it is the refund that was made, settled once, suspense at zero', async () => {
    const r = await refused('lost');
    const ask = vi.spyOn(funding(), 'refund');
    expect(await sweep(later(10 * MINUTE))).toMatchObject({ taken: 1, settled: 1, cases: 0, errors: [] });
    expect(ask.mock.calls).toEqual([[{ loadId: r.vendor, amount: money(5_000n, 'USD') }, r.refund]]);
    expect(funding().refundCount(r.vendor)).toBe(1);
    expect(await steps(r.refund)).toEqual(['settle']);
    expect(await suspense(r.id, r.refundId)).toBe(0n);
    expect(await sweep(later(DAY))).toMatchObject({ taken: 0 });
    expect(await refundCases(r.id)).toEqual([]);
  });

  it('never made, it is refused: failed with the code, one case, no refund at the provider, and the booking can then be corrected', async () => {
    const r = await refused('unsent');
    expect(await sweep(later(10 * MINUTE))).toMatchObject({ taken: 1, failed: 1, errors: [] });
    expect(await refundOf(r.refund)).toMatchObject({ state: 'failed', failureCode: 'VALIDATION_FAILED' });
    expect(funding().refundCount(r.vendor)).toBe(0);
    expect(await refundCases(r.id)).toMatchObject([{ status: 'open', severity: 'high', payload: { loadTransferId: r.id, refundTransferId: r.refundId, failureCode: 'VALIDATION_FAILED' } }]);
    expect([await steps(r.refund), await suspense(r.id)]).toEqual([[], -5_000n]);
    await correct(closedKey(r.workflow));
    expect(await suspense(r.id)).toBe(0n);
  });

  it('a refusal and its case commit together: a run that stops at the case leaves the refund submitted, and the next one ends it', async () => {
    const r = await refused('unsent');
    const real = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementation(((fn: Parameters<typeof db.transaction>[0]) =>
      real((tx) => fn({ query: (q, p) => (q.includes('insert into ops.case') ? Promise.reject(stopped) : tx.query(q, p)) }))) as typeof db.transaction);
    expect(await sweep(later(10 * MINUTE))).toMatchObject({ open: 1, errors: [{ transferId: r.refundId, code: 'ERROR' }] });
    spy.mockRestore();
    expect([(await refundOf(r.refund)).state, await refundCases(r.id)]).toEqual(['submitted', []]);
    expect(await sweep(later(20 * MINUTE))).toMatchObject({ failed: 1 });
    expect(await refundCases(r.id)).toHaveLength(1);
  });

  it('a refund that another run ended since it was chosen is not asked for', async () => {
    const r = await refused('unsent');
    const real = db.query.bind(db);
    vi.spyOn(db, 'query').mockImplementation((async (q: string, p?: unknown[]) => {
      if (q.includes('insert into ops.load_check')) await s().transfers.apply(r.refundId, 'fail', NOW, { failureCode: 'DECLINED' });
      return real(q, p);
    }) as typeof db.query);
    const ask = vi.spyOn(funding(), 'refund');
    expect(await sweep(later(10 * MINUTE))).toMatchObject({ taken: 1, failed: 1, errors: [] });
    expect(ask).not.toHaveBeenCalled();
  });

  it('an outage changes nothing', async () => {
    const r = await refused('unsent');
    vi.spyOn(funding(), 'refund').mockRejectedValue(down());
    expect(await sweep(later(10 * MINUTE))).toMatchObject({ open: 1, cases: 0, errors: [{ transferId: r.refundId, code: 'PROVIDER_UNAVAILABLE' }] });
    expect([(await refundOf(r.refund)).state, await steps(r.refund), await suspense(r.id), await refundCases(r.id)]).toEqual(['submitted', [], -5_000n, []]);
  });

  it('a refund the provider takes time over is linked, and the present reads settle it', async () => {
    const r = await refused('unsent');
    vi.spyOn(funding(), 'refund').mockResolvedValueOnce({ refundId: 're_slow', loadId: r.vendor, amount: money(5_000n, 'USD'), status: 'pending' });
    expect(await sweep(later(10 * MINUTE))).toMatchObject({ taken: 1, open: 1, errors: [] });
    expect(await vendorRefund(r.refund)).toBe('re_slow');
    expect(await sweep(later(2 * HOUR))).toMatchObject({ taken: 0 });
    expect((await pendingClosedRefunds(db, s().transfers, later(2 * HOUR), 10 * MINUTE, 50, 'simulator')).map((t) => t.id)).toEqual([r.refundId]);
  });

  it('a load left with the credit is not asked for; a case after 24 hours', async () => {
    const r = await refused('unsent');
    await openCase(db, { kind: CLOSED_CASE, dedupeKey: closedCaseKey(r.id), severity: 'high', payload: { transferId: r.id, stage: 'after_credit' }, now: NOW });
    const ask = vi.spyOn(funding(), 'refund');
    expect(await sweep(later(23 * HOUR))).toMatchObject({ taken: 1, open: 1, cases: 0, errors: [] });
    expect(await sweep(later(24 * HOUR))).toMatchObject({ taken: 1, open: 1, cases: 1 });
    expect(ask).not.toHaveBeenCalled();
    expect(await refundCases(r.id)).toMatchObject([{ payload: { failureCode: 'REFUND_UNCONFIRMED', refundState: 'submitted' } }]);
  });

  it('a refund still created was never sent: it ends cancelled and the provider is not asked', async () => {
    const r = await refused('create', false);
    await s().transfers.apply(r.id, 'fail', NOW, { failureCode: MEMBER_CLOSED });
    const ask = vi.spyOn(funding(), 'refund');
    expect(await sweep(later(10 * MINUTE))).toMatchObject({ taken: 1, cancelled: 1, cases: 0, errors: [] });
    expect((await s().transfers.history(r.refundId)).map((e) => e.to)).toEqual(['created', 'cancelled']);
    expect(ask).not.toHaveBeenCalled();
  });

  it.each(['create', 'unsent'] as const)('while the load is live the sweep does not ask (%s); a case after 24 hours with the state, and its own rerun ends the refund', async (stop) => {
    const r = await refused(stop, false);
    const ask = vi.spyOn(funding(), 'refund');
    expect(await sweep(later(23 * HOUR))).toMatchObject({ taken: 1, open: 1, cases: 0, errors: [] });
    expect(await sweep(later(24 * HOUR))).toMatchObject({ cases: 1 });
    expect(await sweep(later(25 * HOUR))).toMatchObject({ taken: 1, cases: 0 });
    expect(ask).not.toHaveBeenCalled();
    const state = stop === 'create' ? 'created' : 'submitted';
    expect((await refundOf(r.refund)).state).toBe(state);
    expect(await refundCases(r.id)).toMatchObject([{ payload: { loadTransferId: r.id, refundTransferId: r.refundId, failureCode: 'REFUND_UNCONFIRMED', refundState: state } }]);
    await s().loads.applyVendorLoad(r.vendor, later(26 * HOUR));
    expect((await refundOf(r.refund)).state).toBe('settled');
  });

  it.each(['create', 'unsent'] as const)('another provider is bound (%s): nothing is written, a case after 24 hours; bound again, the refund ends', async (stop) => {
    const r = await refused(stop, false);
    await s().transfers.apply(r.id, 'fail', NOW, { failureCode: MEMBER_CLOSED });
    const ask = vi.spyOn(funding(), 'refund');
    const before = await refundOf(r.refund);
    expect(await sweep(later(24 * HOUR), undefined, elsewhere().deps)).toMatchObject({ taken: 1, open: 1, cases: 1, errors: [] });
    expect(ask).not.toHaveBeenCalled();
    expect(await refundOf(r.refund)).toEqual(before);
    expect(await sweep(later(25 * HOUR))).toMatchObject(stop === 'create' ? { cancelled: 1 } : { settled: 1 });
  });
});

describe('TST-WAL-005: a refund that asking does not end (T-2014)', () => {
  const at = (hours: number) => sweep(later(hours * HOUR));

  it.each([['created', 'refund_not_sent'], ['submitted', 'refund_unlinked']] as const)('%s: nothing at 23 hours, one case at 24 (%s), none on later runs or after a decision, and the sweep goes on asking', async (state, reason) => {
    const { m, l, id } = await stuck(state);
    const fails = state === 'created' ? vi.spyOn(s().ledger, 'postNoOverdraft').mockRejectedValue(new Error('no')) : vi.spyOn(funding(), 'refund').mockRejectedValue(down());
    expect(await at(23)).toMatchObject({ taken: 1, open: 1, cases: 0 });
    expect(await casesOf(id)).toEqual([]);
    expect(await at(24)).toMatchObject({ cases: 1 });
    const key = `refund-recon:US:${id}:${reason}`;
    expect(await casesOf(id)).toEqual([
      {
        kind: 'recon_break', key, severity: 'high', status: 'open',
        payload: { reason, transferId: id, state, idempotencyKey: l.key, amount: { minor: '3000', currency: 'USD' }, createdAt: NOW.toISOString(), loadTransferId: l.id, partyId: m.party, provider: 'simulator', lastError: state === 'created' ? 'ERROR' : 'PROVIDER_UNAVAILABLE' },
      },
    ]);
    expect(await at(25)).toMatchObject({ taken: 1, cases: 0 });
    await decide(key);
    expect(await at(26)).toMatchObject({ taken: 1, cases: 0 });
    expect(await casesOf(id)).toMatchObject([{ status: 'resolved' }]);
    expect(fails).toHaveBeenCalledTimes(4);
    fails.mockRestore();
    expect(await at(27)).toMatchObject({ settled: 1 });
    expect(await m.status()).toBe('closed');
  });

  it('a refund made long before a new Close submits it: the 24 hours of refund_unlinked count from the submit', async () => {
    const { m, id } = await stuck('created');
    vi.spyOn(funding(), 'refund').mockRejectedValue(down());
    await expect(m.close(later(30 * HOUR))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await s().transfers.get(id))!.state).toBe('submitted');
    for (const hours of [31, 53]) expect(await at(hours)).toMatchObject({ taken: 1, open: 1, cases: 0 });
    expect(await casesOf(id)).toEqual([]);
    expect(await at(54)).toMatchObject({ cases: 1 });
    expect(await casesOf(id)).toMatchObject([{ payload: { reason: 'refund_unlinked', state: 'submitted', createdAt: NOW.toISOString() } }]);
  });

  it('a case under another of the three reasons, the nightly one included, is the only one', async () => {
    const { id } = await stuck('submitted');
    await openCase(db, { kind: 'recon_break', dedupeKey: `refund-recon:US:${id}:refund_unlinked`, severity: 'high', payload: { reason: 'refund_unlinked', transferId: id }, now: NOW });
    const created = await stuck('created');
    await openCase(db, { kind: 'recon_break', dedupeKey: `refund-recon:US:${created.id}:refund_stuck`, severity: 'high', payload: { reason: 'refund_stuck', transferId: created.id }, now: NOW });
    vi.spyOn(funding(), 'refund').mockRejectedValue(down());
    vi.spyOn(s().ledger, 'postNoOverdraft').mockRejectedValue(new Error('no'));
    expect(await at(24)).toMatchObject({ taken: 2, open: 2, cases: 0 });
    expect([(await casesOf(id)).length, (await casesOf(created.id)).length]).toEqual([1, 1]);
  });

  it('pending at the provider: no case at 9 days, one at 10, with no error in it; it settles when it arrives', async () => {
    const { m, l, id } = await stuck('submitted', 'pm_slowrefund');
    for (const days of [1, 9]) expect(await sweep(later(days * DAY))).toMatchObject({ taken: 1, open: 1, cases: 0, errors: [] });
    expect(await sweep(later(10 * DAY))).toMatchObject({ cases: 1 });
    const [c] = await casesOf(id);
    expect(c).toMatchObject({ key: `refund-recon:US:${id}:refund_stuck`, severity: 'high', payload: { reason: 'refund_stuck', state: 'submitted' } });
    expect(c!.payload).not.toHaveProperty('lastError');
    funding().settleRefund(await vendorRefund(l.key));
    expect(await sweep(later(11 * DAY))).toMatchObject({ settled: 1, cases: 0 });
    expect(await m.status()).toBe('closed');
  });

  it('a reference the provider does not know: one case at 24 hours', async () => {
    const { id } = await stuck('submitted');
    await linkRef(db, { entityType: 'refund', entityId: id, provider: 'simulator', externalId: `re_nowhere_${id}` });
    expect(await at(23)).toMatchObject({ open: 1, cases: 0, errors: [{ transferId: id, code: 'UNKNOWN_REFUND' }] });
    expect(await at(24)).toMatchObject({ cases: 1 });
    expect(await casesOf(id)).toMatchObject([{ key: `refund-recon:US:${id}:refund_stuck`, payload: { lastError: 'UNKNOWN_REFUND' } }]);
  });

  it.each(['created', 'submitted'] as const)('another provider is bound: a %s refund is not asked for and stays as it is, for the sweep and for a Close, one case; bound again, it ends', async (state) => {
    const { m, l, id } = await stuck(state);
    const ask = vi.spyOn(funding(), 'refund');
    const { closure, deps: other } = elsewhere();
    const before = [await refundOf(l.key), await steps(l.key), await m.purse()];
    expect(await closure.close(m.party, later(MINUTE))).toMatchObject({ state: 'refunding' });
    expect([await refundOf(l.key), await steps(l.key), await m.purse()]).toEqual(before);
    expect(await sweep(later(23 * HOUR), undefined, other)).toMatchObject({ taken: 1, open: 1, cases: 0, errors: [] });
    expect(await sweep(later(24 * HOUR), undefined, other)).toMatchObject({ taken: 1, open: 1, cases: 1, errors: [] });
    expect([await refundOf(l.key), await steps(l.key), await m.purse()]).toEqual(before);
    expect(ask).not.toHaveBeenCalled();
    expect(await casesOf(id)).toMatchObject([{ payload: { reason: state === 'created' ? 'refund_not_sent' : 'refund_unlinked', provider: 'simulator' } }]);
    expect(await sweep(later(25 * HOUR))).toMatchObject({ taken: 1, settled: 1 });
    expect([await steps(l.key), funding().refundCount(l.vendor), await m.status()]).toEqual([PAID, 1, 'closed']);
  });
});

describe('TST-WAL-005: a refund to be paid by hand is left out (T-2132)', () => {
  const byHand = async (transferId: string) => (await db.query(`select 1 from ops.case where kind = 'closure_refund_by_hand' and payload->>'transferId' = $1`, [transferId])).rows.length;
  const none = () => vi.spyOn(funding(), 'refund').mockRejectedValue(new FundingError('UNSUPPORTED_METHOD', 'no refunds here'));

  it('marked by the sweep long after its waiting time: the one case is for finance, and later runs take nothing and ask nothing', async () => {
    const { m, l, id } = await stuck('submitted');
    const ask = none();
    expect(await sweep(later(25 * HOUR))).toEqual({ taken: 1, settled: 0, failed: 0, cancelled: 0, open: 1, cases: 0, outage: false, errors: [] });
    expect([await byHand(id), (await casesOf(id)).length]).toEqual([1, 0]);
    ask.mockClear();
    const read = vi.spyOn(funding(), 'getRefund');
    for (const days of [2, 11, 40]) expect(await sweep(later(days * DAY))).toMatchObject({ taken: 0, cases: 0 });
    expect(ask).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect([await byHand(id), (await casesOf(id)).length]).toEqual([1, 0]);
    expect([(await refundOf(l.key)).state, await steps(l.key), await m.purse(), await m.status()]).toEqual(['submitted', ['hold'], [0n, 3_000n], 'active']);
  });

  it('marked by a Close: the sweep never takes it', async () => {
    const m = await member();
    const l = await m.load(3_000n);
    const ask = none();
    expect(await m.close()).toMatchObject({ state: 'refunding' });
    const { id } = await refundOf(l.key);
    ask.mockClear();
    expect(await sweep(later(40 * DAY))).toMatchObject({ taken: 0, cases: 0 });
    expect(ask).not.toHaveBeenCalled();
    expect([await byHand(id), (await casesOf(id)).length]).toEqual([1, 0]);
  });

  it('one that has a reference at the provider is read by the sweep, never sent, and gets no second case', async () => {
    const m = await member();
    const l = await m.load(3_000n, 'pm_slowrefund');
    const ask = none();
    await m.close();
    const { id } = await refundOf(l.key);
    ask.mockRestore();
    const made = await funding().refund({ loadId: l.vendor, amount: money(3_000n, 'USD') }, l.key);
    await linkRef(db, { entityType: 'refund', entityId: id, provider: 'simulator', externalId: made.refundId });
    const sent = vi.spyOn(funding(), 'refund');
    expect(await sweep(later(40 * DAY))).toMatchObject({ taken: 1, open: 1, cases: 0, errors: [] });
    expect((await casesOf(id)).length).toBe(0);
    funding().settleRefund(made.refundId);
    expect(await sweep(later(41 * DAY))).toMatchObject({ taken: 1, settled: 1, cases: 0 });
    expect(sent).not.toHaveBeenCalled();
    expect([await steps(l.key), await m.status()]).toEqual([PAID, 'closed']);
  });
});
