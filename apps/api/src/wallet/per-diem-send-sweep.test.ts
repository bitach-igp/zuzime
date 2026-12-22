// TST-PAY-003 and TST-AUTH-003 (T-1736): `sweepPerDiemSends`, the release of held sends, over PGlite with the real service, move, outcome, store,
// recipient and limit code, and `MemberAccountSimulator`. Every send is made by `PerDiemSendService.start`. The bank calls and every read of the
// member or the recovery check that no transaction is open (a move's bank call runs inside the leg's own claim, so there it checks only the send's
// row and limit locks). PGlite is one connection, so "two at once" interleaves between transactions; each race is forced by a hook at the named step.
import { randomUUID } from 'node:crypto';
import { DomainError, money, uuidv7 } from '@zuz/domain';
import { BillingSimulator, MemberAccountError, MemberAccountSimulator, type MoveInput, type MoveResult } from '@zuz/ports';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Restriction, UserStatus } from '../auth/repository.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { DatabaseUnavailableError, type Database } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { P2P_ENTITLEMENT, P2pLimitService } from '../p2p/limits.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { NOT_SENT } from './per-diem-move.ts';
import { PerDiemRecipients } from './per-diem-recipient.ts';
import { endHeldSend } from './per-diem-send-outcome.ts';
import { sendById, sendByKey, type PerDiemSend } from './per-diem-send-store.ts';
import { sweepPerDiemSends, type PerDiemSendSweepDeps, type SendSweepResult } from './per-diem-send-sweep.ts';
import { PerDiemSendService, type PerDiemSendDeps } from './per-diem-send.ts';

const NOW = new Date('2026-12-22T09:00:00Z');
const PROVIDER = 'crowded';
const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const ZERO = { released: 0, started: 0, ended: 0, finished: 0, errors: 0 };
/** Over the threshold, so a send to a new person is held. */
const BIG = 20_000n;

let raw: TestDatabase;
let inTx = 0;
/** An open transaction locked a send's row or a member's limit. */
let locked = false;
let failQuery: { match: string; error: Error } | undefined;
const db: Database = {
  query: (text, params) => (failQuery && text.includes(failQuery.match) ? Promise.reject(failQuery.error) : raw.query(text, params)),
  transaction: (fn) =>
    raw.transaction(async (tx) => {
      inTx += 1;
      try {
        return await fn({
          query: (text, params) => {
            if (text.includes("'member-send-") || /per_diem_send .*for update|^update ops\.per_diem_send/s.test(text)) locked = true;
            return failQuery && text.includes(failQuery.match) ? Promise.reject(failQuery.error) : tx.query(text, params);
          },
        });
      } finally {
        inTx -= 1;
        locked = false;
      }
    }),
};
const outside: string[] = [];
const noTx = (what: string): void => {
  if (inTx > 0) outside.push(what);
};

class SpySim extends MemberAccountSimulator {
  calls: string[] = [];
  onMove: ((key: string) => MoveResult | Error | undefined) | undefined;
  /** The bank takes the move, and the answer is lost. */
  lose = false;
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    if (locked) outside.push('move under a send lock');
    this.calls.push(key.slice(key.lastIndexOf(':') + 1));
    const o = this.onMove?.(key);
    if (o instanceof Error) throw o;
    if (o) return o;
    const r = await super.move(input, key);
    if (this.lose) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'lost');
    return r;
  }
}

const users = new Map<string, UserStatus>();
const noT1 = new Set<string>();
const restrictions = new Map<string, Restriction>();
const flags = new Map<string, boolean>();
/** Runs inside each read of the sender's recovery: the last step of `mayStart`. */
let onMayStart: (() => Promise<void> | void) | undefined;
let home: string | undefined;
let sim: SpySim;
let limits: P2pLimitService;
let memberships: MembershipService;
let service: PerDiemSendService;
let deps: PerDiemSendSweepDeps;
let sendDeps: PerDiemSendDeps;
let n = 0;

interface Person {
  party: string;
  enrolment: string;
  account: string;
}
let a: Person;
let b: Person;

beforeAll(async () => {
  raw = await createTestDatabase();
  const plans = new PlanService(db);
  memberships = new MembershipService(db, plans, new BillingSimulator());
  limits = new P2pLimitService(db, memberships, new EntitlementService(db, plans), plans);
  await plans.ensurePlan('club', 'Zuz');
  await plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: { [P2P_ENTITLEMENT]: { limit: '100000', unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
  await db.query(`update ops.risk_limit set p2p_monthly_minor = 1000000 where currency = 'USD'`);
}, 60_000);
afterAll(() => raw.close());

async function person(inst: string, funds = 0n): Promise<Person> {
  const enrolment = uuidv7(NOW);
  const party = randomUUID();
  n += 1;
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, inst, party]);
  const opened = await sim.openAccount({ subjectId: enrolment, homeRef: home!, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415558${String(1000 + n)}` } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  if (funds > 0n) sim.credit(opened.accountRef, money(funds, 'USD'));
  users.set(party, 'active');
  return { party, enrolment, account: opened.accountRef };
}

beforeEach(async () => {
  // Every case starts with no held send of an earlier one to read.
  await db.query(`update ops.per_diem_send set state = 'cancelled', ended_at = $1 where state = 'held'`, [NOW]);
  casesBefore = await count('ops.case');
  sim = new SpySim();
  home = `h:chap${++n}`;
  inTx = 0;
  outside.length = 0;
  failQuery = undefined;
  onMayStart = undefined;
  restrictions.clear();
  noT1.clear();
  flags.clear();
  flags.set('p2p.enabled', true);
  flags.set('wallet.perDiem', true);
  const inst = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  a = await person(inst, 100_000n);
  b = await person(inst);
  await member();
  const identity: PerDiemSendDeps['identity'] = {
    findUser: async (id) => {
      noTx('findUser');
      const status = users.get(id);
      return status ? ({ partyId: id, status } as Awaited<ReturnType<PerDiemSendDeps['identity']['findUser']>>) : undefined;
    },
    getRestriction: async (id) => {
      noTx('getRestriction');
      await onMayStart?.();
      return restrictions.get(id);
    },
  };
  const kyc: PerDiemSendDeps['kyc'] = {
    isApproved: async (id) => !noT1.has(id),
    requireApproved: async () => undefined,
  };
  const homeOf = async () => home;
  sendDeps = {
    db,
    flags: { isOn: async (k: string) => flags.get(k) ?? false } as PerDiemSendDeps['flags'],
    market: 'IL',
    transfers: new TransferService(db),
    port: sim,
    provider: PROVIDER,
    homeOf,
    recipients: new PerDiemRecipients({ db, provider: PROVIDER, homeOf, identity, kyc }),
    limits,
    identity,
    kyc,
    preferences: { receiveCurrencyOf: async (_id, sent) => sent },
    displayNames: { getMany: async () => new Map() },
    pii: {} as PerDiemSendDeps['pii'],
  };
  service = new PerDiemSendService(sendDeps);
  deps = { db, flags: sendDeps.flags, transfers: sendDeps.transfers, port: sim, provider: PROVIDER, homeOf, limits, sends: service };
});

const member = async () => {
  const m = await memberships.create({ idempotencyKey: `m-${a.party}`, memberPartyId: a.party, funderPartyId: a.party, funderEmail: 'd@example.com', planCode: 'club' }, NOW);
  await memberships.setStatus(m.id, 'active', NOW);
};
const send = async (minor: bigint, now = NOW): Promise<PerDiemSend> => {
  const key = `key-${randomUUID()}`;
  await service.start(a.party, a.enrolment, { toPartyId: b.party, amount: { minor: minor.toString(), currency: 'USD' } }, key, now);
  return (await sendByKey(db, a.party, key))!;
};
const held = (now = NOW) => send(BIG, now);
const sweep = async (now: Date, over: Partial<PerDiemSendSweepDeps> = {}, opts: Parameters<typeof sweepPerDiemSends>[2] = {}): Promise<Omit<SendSweepResult, 'next'>> => {
  const { next: _next, ...rest } = await sweepPerDiemSends({ ...deps, ...over }, now, opts);
  return rest;
};
const row = async (s: PerDiemSend) => (await sendById(db, s.id))!;
const end = async (s: PerDiemSend) => [(await row(s)).state, (await row(s)).failureCode];
const count = async (sql: string, params: unknown[] = []): Promise<number> => (await raw.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const legs = async (s: PerDiemSend) =>
  (await db.query<{ idempotency_key: string; state: string }>('select idempotency_key, state from ops.transfer where idempotency_key like $1 order by idempotency_key desc', [`${s.workflowId}:%`])).rows.map((r) => [r.idempotency_key.split(':').pop(), r.state]);
/** How often the plan usage of the send was given back; the monthly limit frees a send by its row's state. */
const givenBack = (s: PerDiemSend) => count('billing.entitlement_consumption where idempotency_key = $1', [`${s.workflowId}:usage:return`]);
/** Cases opened since this test began. */
let casesBefore = 0;
const cases = async () => (await count('ops.case')) - casesBefore;
const balance = async (p: Person) => (await MemberAccountSimulator.prototype.account.call(sim, p.account)).balance.minor;
const recovery = (party: string, createdAt = at(MIN), until = at(24 * HOUR)) => restrictions.set(party, { partyId: party, createdAt: createdAt.toISOString(), until: until.toISOString(), reason: 'otp_recovery' });

describe('TST-PAY-003: the release', () => {
  it('at 1:59:59 it is left; at 2:00:00 it is released once with two bank moves', async () => {
    const s = await held();
    expect(await sweep(at(2 * HOUR - 1000))).toEqual(ZERO);
    expect([(await row(s)).state, sim.calls]).toEqual(['held', []]);
    expect(await sweep(at(2 * HOUR))).toEqual({ ...ZERO, released: 1, started: 1, finished: 1 });
    expect(await sweep(at(3 * HOUR))).toEqual(ZERO);
    expect([await end(s), sim.calls]).toEqual([['settled', undefined], ['out', 'in']]);
    expect([await balance(a), await balance(b)]).toEqual([80_000n, BIG]);
    expect(outside).toEqual([]);
  });

  it('two sweeps at once, both past the check, make two moves in all', async () => {
    await held();
    let waiting = 0;
    let open!: () => void;
    const both = new Promise<void>((r) => (open = r));
    onMayStart = async () => {
      if (++waiting === 2) open();
      if (waiting <= 2) await both;
    };
    const [x, y] = await Promise.all([sweep(at(2 * HOUR)), sweep(at(2 * HOUR))]);
    expect([x.released + y.released, sim.calls]).toEqual([1, ['out', 'in']]);
  });

  it('a cancel first, or between the check and the release, means zero moves', async () => {
    const first = await held();
    const second = await held();
    expect(await endHeldSend(deps, first.id, 'cancelled', undefined, NOW)).toBe(true);
    onMayStart = async () => void (await endHeldSend(deps, second.id, 'cancelled', undefined, NOW));
    expect(await sweep(at(2 * HOUR))).toEqual(ZERO);
    expect([await end(first), await end(second), sim.calls]).toEqual([['cancelled', undefined], ['cancelled', undefined], []]);
    expect([await givenBack(first), await givenBack(second)]).toEqual([1, 1]);
  });

  it('the balance was spent in the hold: failed with the bank\'s reason, the usage back', async () => {
    const s = await held();
    sim.adjustUnlisted(a.account, money(-90_000n, 'USD'));
    await sweep(at(2 * HOUR));
    expect([await end(s), await givenBack(s), await cases()]).toEqual([['failed', 'INSUFFICIENT_FUNDS'], 1, 0]);
  });
});

/** What happens to a person between the send and the sweep. */
const lost: readonly (readonly [string, () => unknown])[] = [
  ['the recipient closed', () => users.set(b.party, 'closed')],
  ['the recipient lost T1', () => noT1.add(b.party)],
  ['the sender lost T1', () => noT1.add(a.party)],
  ['the sender closed the account', () => users.set(a.party, 'closed')],
];

describe('checked fresh before every release and start', () => {
  it.each([...lost, ['the recipient lost the enrolment', () => db.query(`update org.member set status = 'removed' where id = $1`, [b.enrolment])] as const])('held, and %s: ended, nothing sent', async (_n, happen) => {
    const s = await held();
    await happen();
    await sweep(at(2 * HOUR));
    expect([await end(s), sim.calls, await givenBack(s), await cases()]).toEqual([['failed', NOT_SENT], [], 1, 0]);
  });

  it.each([
    ['in the hold', at(2 * HOUR), at(24 * HOUR)],
    ['when the send is already long due', at(5 * HOUR), at(24 * HOUR)],
    ['when the recovery\'s own hold has ended', at(2 * HOUR), at(HOUR)],
  ] as const)('TST-AUTH-003: a recovery %s cancels the held send and gives the usage back', async (_n, when, until) => {
    const s = await held();
    recovery(a.party, at(MIN), until);
    expect(await sweep(when)).toEqual({ ...ZERO, ended: 1 });
    expect([await end(s), sim.calls, await givenBack(s), await legs(s)]).toEqual([['cancelled', 'RECOVERY_HOLD'], [], 1, []]);
  });

  /** What only the move's own admission sees. */
  const admission: readonly (readonly [string, () => unknown])[] = [
    ['the enrolment ended', () => db.query(`update org.member set status = 'removed' where id = $1`, [a.enrolment])],
    ['the account is unlinked', () => db.query(`delete from ops.external_ref where entity_type = $1 and entity_id = $2`, [PERDIEM_ACCOUNT_REF, b.enrolment])],
    ['the home is gone', () => (home = undefined)],
    ['a member is closed', () => db.query(`insert into identity.user_account (party_id, status, phone_index, phone_sealed, created_at) values ($1, 'closed', $2, $2, $3)`, [b.party, Buffer.from(b.party), NOW])],
    ['a flag is turned off after the check', () => (onMayStart = () => void flags.set('wallet.perDiem', false))],
  ];
  it.each(admission)('the move refuses after the release, %s: the row ends in the same run, with no case', async (_n, happen) => {
    const s = await held();
    await happen();
    await sweep(at(2 * HOUR));
    expect([await end(s), sim.calls, await givenBack(s), await cases()]).toEqual([['failed', NOT_SENT], [], 1, 0]);
  });

  it('a recovery made between the release and the move: nothing sent, the send ends', async () => {
    const s = await held();
    let checks = 0;
    onMayStart = () => void (++checks === 2 && recovery(a.party));
    expect(await sweep(at(2 * HOUR))).toEqual({ ...ZERO, released: 1, ended: 1 });
    expect([await end(s), sim.calls, await givenBack(s)]).toEqual([['failed', NOT_SENT], [], 1]);
  });

  it('a refusal once the leg is at the bank changes no leg, and PROVIDER_UNAVAILABLE ends nothing', async () => {
    for (const code of ['VALIDATION_FAILED', 'PROVIDER_UNAVAILABLE'] as const) {
      const s = await held();
      sim.onMove = () => new MemberAccountError(code, 'no');
      expect(await sweep(at(2 * HOUR))).toEqual({ ...ZERO, released: 1, started: 1 });
      expect([(await row(s)).state, await legs(s), await givenBack(s)]).toEqual(['started', [['out', 'submitted']], 0]);
    }
  });

  it('PROVIDER_UNAVAILABLE from the admission, with no leg yet, ends nothing', async () => {
    const s = await held();
    const down = async () => Promise.reject(new DomainError('PROVIDER_UNAVAILABLE', 'down'));
    expect(await sweep(at(2 * HOUR), { homeOf: down })).toEqual({ ...ZERO, released: 1, started: 1 });
    expect([(await row(s)).state, await legs(s), await givenBack(s)]).toEqual(['started', [], 0]);
  });

  it('a database that does not answer ends nothing, in the check, at the release or in the move', async () => {
    const s = await held();
    const down = new DatabaseUnavailableError(new Error('down'));
    const fails = async (state: string) => {
      const r = await sweepPerDiemSends(deps, at(2 * HOUR));
      expect([r.errors, r.fault, (await row(s)).state, await givenBack(s), await legs(s)]).toEqual([1, down, state, 0, []]);
    };
    onMayStart = () => {
      throw down;
    };
    await fails('held');
    onMayStart = undefined;
    failQuery = { match: 'update ops.per_diem_send', error: down };
    await fails('held');
    failQuery = { match: 'insert into ops.transfer ', error: down };
    await fails('started');
  });
});

describe('never late', () => {
  const DUE = 2 * HOUR;
  const DAY = 24 * HOUR;
  it('24 hours and one minute after it was due it is not sent, and the usage is back once', async () => {
    const s = await held();
    expect(await sweep(at(DUE + DAY + MIN))).toEqual({ ...ZERO, ended: 1 });
    expect(await sweep(at(DUE + DAY + 2 * MIN))).toEqual(ZERO);
    expect([await end(s), sim.calls, await givenBack(s), await legs(s)]).toEqual([['failed', NOT_SENT], [], 1, []]);
  });
  it('at exactly 24 hours it is still sent', async () => {
    const s = await held();
    await sweep(at(DUE + DAY));
    expect((await row(s)).state).toBe('settled');
  });
  it('late beats a recovery: the send fails as not sent', async () => {
    const s = await held();
    recovery(a.party);
    await sweep(at(DUE + DAY + MIN));
    expect(await end(s)).toEqual(['failed', NOT_SENT]);
  });
});

describe('the flags off', () => {
  it.each([['p2p.enabled'], ['wallet.perDiem']])('%s off: nothing is released, and a late send is still ended', async (flag) => {
    const s = await held();
    flags.set(flag, false);
    recovery(a.party);
    expect(await sweep(at(3 * HOUR))).toEqual(ZERO);
    expect([(await row(s)).state, sim.calls]).toEqual(['held', []]);
    expect(await sweep(at(27 * HOUR))).toEqual({ ...ZERO, ended: 1 });
  });

  it('a binding that is not a per-diem one releases nothing', async () => {
    const s = await held();
    expect(await sweep(at(3 * HOUR), { port: undefined })).toEqual(ZERO);
    expect((await row(s)).state).toBe('held');
  });
});

describe('the batch', () => {
  it('a row that fails does not stop the next, and the pages rotate so it cannot starve them', async () => {
    const bad = await held();
    const good = await held(at(1));
    const later = await held(at(2));
    const sends: PerDiemSendSweepDeps['sends'] = {
      mayStart: (s, now) => (s.createdAt.getTime() === bad.createdAt.getTime() ? Promise.reject(new Error('bad row')) : service.mayStart(s, now)),
    };
    const one = await sweepPerDiemSends({ ...deps, sends }, at(3 * HOUR), { limit: 2 });
    expect([one.errors, one.released, (one.fault as Error).message]).toEqual([1, 1, 'bad row']);
    const two = await sweepPerDiemSends({ ...deps, sends }, at(3 * HOUR), { limit: 2, after: one.next });
    expect([two.released, two.next]).toEqual([1, undefined]);
    expect([(await row(bad)).state, (await row(good)).state, (await row(later)).state]).toEqual(['held', 'settled', 'settled']);
  });
});
