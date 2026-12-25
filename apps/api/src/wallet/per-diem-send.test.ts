// TST-PAY-001, 002, 003, 005, 006, 010 and 012 (T-1734, and T-1924: cancel, list and get): `PerDiemSendService` over PGlite, the real move, outcome, store, recipient and limit code,
// and `MemberAccountSimulator` with a spy. Each read outside the database, the bank's balance read included, checks that no transaction is open;
// a move (made inside the leg's own claim transaction) checks that neither send lock is held.
// PGlite is one connection, so "two at once" interleaves between transactions; each race is forced by a hook at the named step.
import { randomBytes, randomUUID } from 'node:crypto';
import { DomainError, money, Secret, uuidv7 } from '@zuz/domain';
import { BillingSimulator, MemberAccountError, MemberAccountSimulator, type MemberAccountView, type MoveInput, type MoveResult } from '@zuz/ports';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Restriction, UserStatus } from '../auth/repository.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { EntitlementService } from '../billing/entitlements.ts';
import { MembershipService } from '../billing/memberships.ts';
import { PlanService } from '../billing/plans.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { DatabaseUnavailableError, type Database } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { P2P_ENTITLEMENT, P2pLimitService } from '../p2p/limits.ts';
import { RECIPIENT_CONTEXT_FLAG, SEND_WIZARD_FLAG } from '../p2p/send.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { legKey, NOT_SENT } from './per-diem-move.ts';
import { PerDiemRecipients } from './per-diem-recipient.ts';
import { endHeldSend, SEND_NOTICE_MARKER } from './per-diem-send-outcome.ts';
import { claimSendKey, insertSend, lockSend, mintSendIds, moveSend, sendByKey } from './per-diem-send-store.ts';
import { PerDiemSendService, SEND_CONNECTION_COL, SEND_NAME_COL, type PerDiemSendDeps } from './per-diem-send.ts';

const NOW = new Date('2026-12-22T09:00:00Z');
const PROVIDER = 'crowded';

let raw: TestDatabase;
/** Open transactions of the database under the service. */
let inTx = 0;
/** An open transaction took the key lock or the limit lock. */
let sendLock = false;
/** Statements that start this way fail, once armed. */
let failQuery: { match: string; error: Error; outsideTxOnly?: boolean } | undefined;
const db: Database = {
  query: (text, params) => {
    if (failQuery && text.includes(failQuery.match)) return Promise.reject(failQuery.error);
    return raw.query(text, params);
  },
  transaction: (fn) =>
    raw.transaction(async (tx) => {
      inTx += 1;
      try {
        return await fn({
          query: (text, params) => {
            if (text.includes("'member-send-")) sendLock = true;
            return failQuery && !failQuery.outsideTxOnly && text.includes(failQuery.match) ? Promise.reject(failQuery.error) : tx.query(text, params);
          },
        });
      } finally {
        inTx -= 1;
        sendLock = false;
      }
    }),
};
/** Fails the test if a call that is not a statement of the transaction is made while one is open. */
const outside: string[] = [];
const noTx = (what: string): void => {
  if (inTx > 0) outside.push(what);
};

class SpySim extends MemberAccountSimulator {
  calls: string[] = [];
  onAccount: (() => Promise<void> | void) | undefined;
  onMove: ((key: string) => MoveResult | Error | undefined) | undefined;
  /** The bank takes the move, and the answer is lost. */
  lose = false;
  override async account(ref: string): Promise<MemberAccountView> {
    noTx('account');
    this.calls.push('account');
    await this.onAccount?.();
    return super.account(ref);
  }
  override async move(input: MoveInput, key: string): Promise<MoveResult> {
    if (sendLock) outside.push('move under a send lock');
    this.calls.push(`move:${key.slice(key.lastIndexOf(':') + 1)}`);
    const o = this.onMove?.(key);
    if (o instanceof Error) throw o;
    if (o) return o;
    const r = await super.move(input, key);
    if (this.lose) throw new MemberAccountError('PROVIDER_UNAVAILABLE', 'lost');
    return r;
  }
}
let sim: SpySim;
const moves = () => sim.calls.filter((c) => c.startsWith('move'));

const users = new Map<string, UserStatus>();
const noT1 = new Set<string>();
const restrictions = new Map<string, Restriction>();
const receives = new Map<string, 'ILS'>();
const names = new Map<string, string>();
let namesFail = false;
let onRestriction: (() => void) | undefined;
const flags = new Map<string, boolean>();
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

let limits: P2pLimitService;
let memberships: MembershipService;
let plans: PlanService;
let deps: PerDiemSendDeps;
let service: PerDiemSendService;
let home = '';

beforeAll(async () => {
  raw = await createTestDatabase();
  plans = new PlanService(db);
  memberships = new MembershipService(db, plans, new BillingSimulator());
  limits = new P2pLimitService(db, memberships, new EntitlementService(db, plans), plans);
  await plans.ensurePlan('club', 'Zuz');
  await plans.createVersion({ planCode: 'club', price: money(4_900n, 'USD'), termMonths: 10, entitlements: { [P2P_ENTITLEMENT]: { limit: '20000', unit: 'minor', period: 'month' } }, effectiveFrom: new Date('2026-01-01T00:00:00Z') });
}, 60_000);
afterAll(() => raw.close());

interface Person {
  party: string;
  enrolment: string;
  account: string;
}
let a: Person;
let b: Person;
let n = 0;

async function person(inst: string, funds = 0n): Promise<Person> {
  const enrolment = uuidv7(NOW);
  const party = randomUUID();
  n += 1;
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, inst, party]);
  const opened = await sim.openAccount({ subjectId: enrolment, homeRef: home, owner: { firstName: 'Test', lastName: 'Owner', email: 'owner@example.test', mobile: `+1415557${String(1000 + n)}` } }, `open-${enrolment}`);
  if (!('accountRef' in opened)) throw new Error('no account');
  await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: enrolment, provider: PROVIDER, externalId: opened.accountRef });
  if (funds > 0n) sim.credit(opened.accountRef, money(funds, 'USD'));
  users.set(party, 'active');
  return { party, enrolment, account: opened.accountRef };
}

beforeEach(async () => {
  sim = new SpySim();
  home = `h:chap${++n}`;
  inTx = 0;
  outside.length = 0;
  failQuery = undefined;
  namesFail = false;
  onRestriction = undefined;
  restrictions.clear();
  flags.clear();
  flags.set('p2p.enabled', true);
  flags.set('wallet.perDiem', true);
  await db.query(`update ops.risk_limit set p2p_monthly_minor = 1000000 where currency = 'USD'`);
  const inst = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  a = await person(inst, 100_000n);
  b = await person(inst);
  const identity: PerDiemSendDeps['identity'] = {
    findUser: async (id) => {
      noTx('findUser');
      const status = users.get(id);
      return status ? ({ partyId: id, status } as Awaited<ReturnType<PerDiemSendDeps['identity']['findUser']>>) : undefined;
    },
    getRestriction: async (id) => {
      noTx('getRestriction');
      onRestriction?.();
      return restrictions.get(id);
    },
  };
  const kyc: PerDiemSendDeps['kyc'] = {
    isApproved: async (id) => {
      noTx('isApproved');
      return !noT1.has(id);
    },
    requireApproved: async (id) => {
      noTx('requireApproved');
      if (noT1.has(id)) throw new DomainError('FORBIDDEN', 'Identity verification (T1) is required');
    },
  };
  const homeOf = async (_institution: string, client?: unknown) => {
    if (!client) noTx('homeOf');
    return home;
  };
  deps = {
    db,
    flags: new StaticFlags(undefined, {}),
    market: 'IL',
    transfers: new TransferService(db),
    port: sim,
    provider: PROVIDER,
    homeOf,
    recipients: new PerDiemRecipients({ db, provider: PROVIDER, homeOf, identity, kyc }),
    limits,
    identity,
    kyc,
    preferences: {
      receiveCurrencyOf: async (id, sent) => {
        noTx('receiveCurrencyOf');
        return receives.get(id) ?? sent;
      },
    },
    displayNames: {
      getMany: async (ids) => {
        noTx('getMany');
        if (namesFail) throw new Error('cipher');
        return new Map(ids.map((id) => [id, names.has(id) ? { displayName: names.get(id)! } : {}]));
      },
    },
    pii,
    contextThresholds: { USD: 1_000n },
    wizardOrganizations: [{ id: 'org-1', name: 'Example' }],
  };
  deps.flags = { isOn: async (k: string) => flags.get(k) ?? false } as PerDiemSendDeps['flags'];
  service = new PerDiemSendService(deps);
});

const body = (minor: bigint, over: Record<string, unknown> = {}) => ({ toPartyId: b.party, amount: { minor: minor.toString(), currency: 'USD' }, ...over });
const newKey = () => `key-${randomUUID()}`;
const send = (minor = 2_500n, key = newKey(), over: Record<string, unknown> = {}, now = NOW) => service.start(a.party, a.enrolment, body(minor, over), key, now);
const refusal = async (p: Promise<unknown>) => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  if (!(e instanceof DomainError)) throw new Error(`expected a refusal, got ${String(e)}`);
  return { code: e.code, ...e.extra } as { code: string; [extra: string]: unknown };
};
const count = async (sql: string, params: unknown[] = []): Promise<number> => (await raw.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const sends = () => count('ops.per_diem_send where from_party_id = $1', [a.party]);
const row = async (key: string) => (await sendByKey(db, a.party, key))!;
const usage = async (key: string, suffix = '') => count('billing.entitlement_consumption where idempotency_key = $1', [`${(await row(key)).workflowId}:usage${suffix}`]);
const balance = async (p: Person) => (await MemberAccountSimulator.prototype.account.call(sim, p.account)).balance.minor;
const member = async () => {
  const m = await memberships.create({ idempotencyKey: `m-${a.party}`, memberPartyId: a.party, funderPartyId: a.party, funderEmail: 'd@example.com', planCode: 'club' }, NOW);
  await memberships.setStatus(m.id, 'active', NOW);
};
/** Nothing on the ledger rail: no two-party transfer and no journal, so no purse moved. */
const noFallback = async () => {
  expect(await count('ops.transfer where from_party_id = $1 and to_party_id is not null', [a.party])).toBe(0);
  expect(await count('ledger.journal')).toBe(0);
};
describe('TST-PAY-001: one record, two bank legs', () => {
  it('a send makes two moves in order, is settled, and posts no journal; no lock is held over a call', async () => {
    await member();
    names.set(b.party, 'Dov L.');
    const key = newKey();
    const out = await send(2_500n, key, { note: 'lunch' });
    const r = await row(key);
    expect(out).toEqual({ id: r.id, toPartyId: b.party, state: 'settled', amount: money(2_500n, 'USD'), createdAt: NOW, recipientName: 'Dov L.', note: 'lunch' });
    expect(sim.calls).toEqual(['account', 'move:out', 'move:in']);
    expect([await balance(a), await balance(b)]).toEqual([97_500n, 2_500n]);
    expect(r.state).toBe('settled');
    expect(await usage(key)).toBe(1);
    // The legs run under the minted workflow id, never under the public one.
    expect(await deps.transfers.byKey(legKey(r.workflowId, 'out'))).toBeDefined();
    expect(await deps.transfers.byKey(legKey(r.id, 'out'))).toBeUndefined();
    expect(outside).toEqual([]);
    await noFallback();
  });

  it('a name that cannot be read is left out; the send is still answered', async () => {
    namesFail = true;
    expect((await send()).state).toBe('settled');
  });
});

describe('TST-PAY-005: one key, one send', () => {
  it('a replay only reads; changed input is 409; the ledger rail cannot take the key', async () => {
    const key = newKey();
    const first = await send(2_500n, key);
    sim.calls = [];
    flags.clear();
    expect(await send(2_500n, key)).toEqual(first);
    expect(await service.keyState(a.party, key)).toEqual(first);
    for (const changed of [body(2_600n), body(2_500n, { note: 'x' }), body(2_500n, { toPartyId: randomUUID() })]) {
      expect((await refusal(service.start(a.party, a.enrolment, changed, key, NOW))).code).toBe('IDEMPOTENCY_CONFLICT');
    }
    expect((await refusal(service.replay(a.party, randomUUID(), body(2_500n), key))).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(sim.calls).toEqual([]);
    expect(await sends()).toBe(1);
    expect((await refusal(db.transaction((tx) => claimSendKey(tx, a.party, key, 'ledger')))).code).toBe('IDEMPOTENCY_CONFLICT');
    expect(await service.replay(a.party, a.enrolment, body(1n), newKey())).toBeUndefined();
    expect(await service.keyState(a.party, newKey())).toBe('unused');
  });

  it('a replay of a `started` send with no leg calls no bank and starts nothing', async () => {
    onRestriction = () => {
      throw new Error('identity is down');
    };
    const key = newKey();
    expect((await send(2_500n, key)).state).toBe('pending');
    sim.calls = [];
    onRestriction = undefined;
    expect((await send(2_500n, key)).state).toBe('pending');
    expect(sim.calls).toEqual([]);
  });

  describe('two at once with one key: one send, two moves, the same answer', () => {
    const both = async (key: string, minor = 2_500n) => {
      const [x, y] = await Promise.all([send(minor, key), send(minor, key)]);
      expect(y.id).toBe(x.id);
      expect(await sends()).toBe(1);
      expect(moves()).toEqual(['move:out', 'move:in']);
      expect(outside).toEqual([]);
    };
    it('a limit that fits one send only', async () => {
      await db.query(`update ops.risk_limit set p2p_monthly_minor = 3000 where currency = 'USD'`);
      await both(newKey());
    });
    it('a plan allowance that fits one only', async () => {
      await member();
      await both(newKey(), 14_000n);
    });
    it('a balance the first one spends before the second reads it', async () => {
      const key = newKey();
      sim.adjustUnlisted(a.account, money(-88_000n, 'USD'));
      let winner: Promise<unknown> | undefined;
      let reads = 0;
      sim.onAccount = async () => {
        reads += 1;
        // The loser: it has passed the replay, and reads the balance after the winner has moved the money.
        if (reads === 1) {
          winner = send(10_000n, key);
          await winner;
        }
      };
      const loser = await send(10_000n, key);
      expect(loser).toEqual(await winner);
      expect(await sends()).toBe(1);
      expect(moves()).toEqual(['move:out', 'move:in']);
    });
  });

  it('a late original: the key closed while it was running records and consumes nothing', async () => {
    await member();
    const key = newKey();
    sim.onAccount = async () => {
      expect(await service.close(a.party, key)).toBeUndefined();
    };
    expect(await refusal(send(2_500n, key))).toEqual({ code: 'IDEMPOTENCY_CONFLICT', reason: 'start_new_send' });
    expect([await sends(), moves().length, await count('billing.entitlement_consumption c join billing.membership m on m.id = c.membership_id where m.member_party_id = $1', [a.party])]).toEqual([0, 0, 0]);
    expect(await service.keyState(a.party, key)).toBe('closed');
    expect((await refusal(service.replay(a.party, a.enrolment, body(2_500n), key))).reason).toBe('start_new_send');
  });

  it('the other order: close answers the recorded send, held or pending, and changes nothing', async () => {
    const heldKey = newKey();
    const held = await send(20_000n, heldKey);
    sim.onMove = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
    const pendingKey = newKey();
    const pending = await send(2_500n, pendingKey);
    expect([held.state, pending.state]).toEqual(['held', 'pending']);
    const before = [await row(heldKey), await row(pendingKey)];
    expect(await service.close(a.party, heldKey)).toEqual(held);
    expect(await service.close(a.party, pendingKey)).toEqual(pending);
    expect([await row(heldKey), await row(pendingKey)]).toEqual(before);
  });
});

describe('TST-PAY-005: close answers the recorded send in every state and changes nothing', () => {
  /** Held sends first: a settled one would end "new" for this pair. */
  const states: readonly (readonly [string, bigint, (key: string) => Promise<void> | void, string | undefined])[] = [
    ['held', 20_000n, () => undefined, undefined],
    ['cancelled', 20_000n, async (key) => void (await endHeldSend(deps, (await row(key)).id, 'cancelled', 'RECOVERY_HOLD', NOW)), 'RECOVERY_HOLD'],
    ['pending', 2_500n, () => void (sim.onMove = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'down')), undefined],
    ['failed', 2_500n, () => void (sim.onMove = () => ({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' }) as MoveResult), 'INSUFFICIENT_FUNDS'],
    ['returned', 2_500n, () => void (sim.onMove = (k) => (k.endsWith(':in') ? ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' } as MoveResult) : undefined)), undefined],
    ['in_review', 2_500n, () => void (sim.onMove = (k) => (k.endsWith(':out') ? undefined : ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' } as MoveResult))), undefined],
    ['settled', 2_500n, () => undefined, undefined],
  ];
  it.each(states)('%s', async (state, amount, arrange, failureCode) => {
    const key = newKey();
    // `cancelled` is reached from a held send; every other state by what the bank answers its moves.
    if (state !== 'cancelled') await arrange(key);
    await send(amount, key);
    if (state === 'cancelled') await arrange(key);
    const before = await row(key);
    sim.calls = [];
    const answer = await service.close(a.party, key);
    expect([answer?.id, answer?.state, answer?.failureCode]).toEqual([before.id, state, failureCode]);
    expect(await row(key)).toEqual(before);
    expect(await service.keyState(a.party, key)).toEqual(answer);
    expect(sim.calls).toEqual([]);
  });
});

describe('TST-PAY-002: the limit', () => {
  it('two sends at once that only fit one at a time: one is accepted, one records nothing', async () => {
    await db.query(`update ops.risk_limit set p2p_monthly_minor = 3000 where currency = 'USD'`);
    const r = await Promise.allSettled([send(), send()]);
    expect(r.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(r.flatMap((x) => (x.status === 'rejected' ? [(x.reason as DomainError).code] : []))).toEqual(['LIMIT_EXCEEDED']);
    expect([await sends(), moves().length]).toEqual([1, 2]);
  });
});

describe('TST-PAY-003: a new person waits', () => {
  it('150.00 runs at once; 150.01 is held, unreserved, with nothing sent', async () => {
    expect((await send(15_000n)).state).toBe('settled');
    const c = await person((await db.query<{ institution_id: string }>('select institution_id from org.member where id = $1', [a.enrolment])).rows[0]!.institution_id);
    sim.calls = [];
    const held = await send(15_001n, newKey(), { toPartyId: c.party });
    expect(held).toMatchObject({ state: 'held', reserved: false, holdReleasesAt: new Date('2026-12-22T11:00:00Z') });
    expect(moves()).toEqual([]);
    expect(await count('ops.transfer where from_party_id = $1 and to_party_id is null and created_at >= $2', [a.party, NOW])).toBe(1);
    expect(await balance(a)).toBe(85_000n);
  });

  it('a settled send on either rail ends "new"; a pending one and one the other way do not', async () => {
    sim.onMove = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'down');
    expect((await send()).state).toBe('pending');
    expect((await send(20_000n)).state).toBe('held');
    const settled = (from: string, to: string) =>
      db.query(`insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, amount_minor, currency, state, market, created_at, updated_at) values ($1, $2, 'p2p', $3, $4, 100, 'USD', 'settled', 'IL', $5, $5)`, [uuidv7(NOW), newKey(), from, to, NOW]);
    await settled(b.party, a.party);
    expect((await send(20_000n)).state).toBe('held');
    await settled(a.party, b.party);
    sim.onMove = undefined;
    expect((await send(20_000n)).state).toBe('settled');
  });

  it('a settled per-diem send ends "new"', async () => {
    expect((await send()).state).toBe('settled');
    expect((await send(20_000n)).state).toBe('settled');
  });
});

describe('a refusal records nothing and never falls back to the ledger', () => {
  const refused = async (p: () => Promise<unknown>, code: string) => {
    const got = await refusal(p());
    expect(got.code).toBe(code);
    expect([await sends(), moves().length, await count('ops.transfer where from_party_id = $1', [a.party])]).toEqual([0, 0, 0]);
    await noFallback();
    return got;
  };
  it.each([['p2p.enabled'], ['wallet.perDiem'], ['both']])('%s off: FEATURE_OFF with no port call', async (off) => {
    for (const f of off === 'both' ? ['p2p.enabled', 'wallet.perDiem'] : [off]) flags.set(f, false);
    await refused(() => send(), 'FEATURE_OFF');
    expect(sim.calls).toEqual([]);
  });
  it('no binding', async () => {
    deps.port = undefined;
    await refused(() => send(), 'FEATURE_OFF');
    expect(sim.calls).toEqual([]);
  });
  it('the bank unreadable, too little money, a frozen account', async () => {
    sim.onAccount = () => Promise.reject(new MemberAccountError('PROVIDER_UNAVAILABLE', 'down'));
    await refused(() => send(), 'PROVIDER_UNAVAILABLE');
    sim.onAccount = undefined;
    expect(await refused(() => send(100_001n), 'INSUFFICIENT_FUNDS')).toMatchObject({ available: '100000' });
    sim.setStatus(a.account, 'frozen');
    await refused(() => send(), 'FEATURE_OFF');
  });
  it('the sender: closed, without T1, another member\'s enrolment', async () => {
    users.set(a.party, 'closed');
    await refused(() => send(), 'UNAUTHENTICATED');
    users.set(a.party, 'active');
    noT1.add(a.party);
    await refused(() => send(), 'FORBIDDEN');
    noT1.delete(a.party);
    await refused(() => service.start(a.party, b.enrolment, body(1n), newKey(), NOW), 'NOT_FOUND');
    expect(sim.calls).toEqual([]);
  });
  it('the recipient, asked afresh each time', async () => {
    expect((await send()).state).toBe('settled');
    users.set(b.party, 'closed');
    sim.calls = [];
    expect((await refusal(send())).code).toBe('NOT_FOUND');
    expect([await sends(), sim.calls.length]).toEqual([1, 0]);
  });

  it('TST-PAY-006: ILS and a recipient who receives in ILS are 422; a stranger is the plain 404', async () => {
    expect(await refused(() => service.start(a.party, a.enrolment, { toPartyId: b.party, amount: { minor: '100', currency: 'ILS' } }, newKey(), NOW), 'VALIDATION_FAILED')).toMatchObject({ field: 'amount.currency' });
    receives.set(b.party, 'ILS');
    expect(await refused(() => send(), 'VALIDATION_FAILED')).toMatchObject({ field: 'toPartyId', reason: 'usd_only' });
    const stranger = randomUUID();
    receives.set(stranger, 'ILS');
    await refused(() => send(100n, newKey(), { toPartyId: stranger }), 'NOT_FOUND');
  });

  it('TST-PAY-010: with the wizard on each missing field is refused by name; the two texts are stored sealed', async () => {
    const full: Record<string, string> = { recipientName: 'Dov Levi', category: 'student', israelConnection: 'studies here', qualificationBasis: 'other', organizationId: 'org-1' };
    flags.set(RECIPIENT_CONTEXT_FLAG, true);
    expect(await refused(() => send(1_000n), 'VALIDATION_FAILED')).toMatchObject({ field: 'recipientContext' });
    flags.set(SEND_WIZARD_FLAG, true);
    const { RECIPIENT_CATEGORIES } = await import('../identity/recipient-profile.ts');
    const { QUALIFICATION_BASES } = await import('../p2p/qualification-basis.ts');
    full['category'] = RECIPIENT_CATEGORIES[0]!;
    full['qualificationBasis'] = QUALIFICATION_BASES[0]!;
    for (const field of Object.keys(full)) {
      const recipientContext = Object.fromEntries(Object.entries(full).filter(([k]) => k !== field));
      expect(await refused(() => send(10n, newKey(), { recipientContext }), 'VALIDATION_FAILED')).toMatchObject({ field: `recipientContext.${field}` });
    }
    const key = newKey();
    await send(2_500n, key, { recipientContext: full });
    const r = await row(key);
    expect(pii.open(r.recipientName!, SEND_NAME_COL)).toBe('Dov Levi');
    expect(pii.open(r.israelConnection!, SEND_CONNECTION_COL)).toBe('studies here');
    expect([r.category, r.qualificationBasis, r.organizationId]).toEqual([full['category'], full['qualificationBasis'], 'org-1']);
  });
});

describe('after the insert: the answer comes from the legs (TST-PAY-012)', () => {
  /** Rejects the named legs: the bank answers each with a frozen account. */
  const rejects = (...legs: string[]) => {
    sim.onMove = (key) => (legs.some((l) => key.endsWith(`:${l}`)) ? ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' } as MoveResult) : undefined);
  };
  const outcomes: readonly (readonly [string, () => void, string, number, string | undefined])[] = [
    ['the bank answers pending', () => {
      sim.onMove = () => ({ status: 'pending', paymentRef: 'p:chap:1' }) as MoveResult;
    }, 'pending', 0, undefined],
    ['the answer is lost after the move', () => {
      sim.lose = true;
    }, 'pending', 0, undefined],
    ['`out` is rejected', () => rejects('out'), 'failed', 1, NOT_SENT],
    ['`in` is rejected', () => rejects('in'), 'returned', 1, undefined],
    ['`in` and `undo` are rejected', () => rejects('in', 'undo'), 'in_review', 0, undefined],
  ];
  it.each(outcomes)('%s', async (_name, arrange, state, givenBack, failureCode) => {
    await member();
    arrange();
    const key = newKey();
    const out = await send(2_500n, key);
    expect([out.state, out.failureCode]).toEqual([state, failureCode]);
    expect(await usage(key, ':return')).toBe(givenBack);
    expect((await row(key)).state).toBe(state === 'failed' || state === 'returned' ? state : 'started');
    await noFallback();
  });

  const shortAtTheBank = () => {
    sim.onMove = () => ({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' }) as MoveResult;
  };

  it('the bank refuses the first leg for funds: closing it unsent changes nothing, and the send says why', async () => {
    await member();
    shortAtTheBank();
    const key = newKey();
    expect(await send(2_500n, key)).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
    expect(await row(key)).toMatchObject({ state: 'failed', failureCode: 'INSUFFICIENT_FUNDS' });
    expect((await deps.transfers.byKey(legKey((await row(key)).workflowId, 'out')))!.failureCode).toBe('INSUFFICIENT_FUNDS');
    expect(await usage(key, ':return')).toBe(1);
  });

  it('a refused send whose read fails afterwards has no notice marker, so the sender is still told', async () => {
    shortAtTheBank();
    failQuery = { match: 'from ops.transfer where idempotency_key = any', error: new DomainError('NOT_FOUND', 'x'), outsideTxOnly: true };
    const key = newKey();
    expect((await refusal(send(2_500n, key))).code).toBe('PROVIDER_UNAVAILABLE');
    failQuery = undefined;
    const r = await row(key);
    expect(r.state).toBe('failed');
    expect(await getMarker(db, SEND_NOTICE_MARKER, r.id)).toBeUndefined();
  });

  it('a refusal of the move before anything went out ends the send NOT_SENT, once', async () => {
    await member();
    const key = newKey();
    onRestriction = () => flags.set('p2p.enabled', false);
    expect(await send(2_500n, key)).toMatchObject({ state: 'failed', failureCode: NOT_SENT });
    expect([moves().length, await usage(key), await usage(key, ':return')]).toEqual([0, 1, 1]);
    expect((await row(key)).state).toBe('failed');
  });

  it('mayStart is read before the move: anything but `ok` sends nothing', async () => {
    onRestriction = () => void restrictions.set(a.party, { partyId: a.party, reason: 'otp_recovery', createdAt: NOW.toISOString(), until: NOW.toISOString() });
    expect(await send()).toMatchObject({ state: 'failed', failureCode: NOT_SENT });
    expect(moves()).toEqual([]);
  });

  it('DatabaseUnavailableError ends nothing and refuses nothing', async () => {
    sim.onMove = () => new DatabaseUnavailableError(new Error('lost'));
    const key = newKey();
    await expect(send(2_500n, key)).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect((await row(key)).state).toBe('started');
    expect((await deps.transfers.byKey(legKey((await row(key)).workflowId, 'out')))!.state).toBe('submitted');
  });

  it('a refusal thrown while the end is recorded or read never reads as nothing happened', async () => {
    const conflict = new DomainError('IDEMPOTENCY_CONFLICT', 'x');
    // The row lock of `finishSend` fails: the legs still answer, and the row is left for the worker.
    failQuery = { match: 'ops.per_diem_send where id = $1 for update', error: conflict };
    const key = newKey();
    expect((await send(2_500n, key)).state).toBe('settled');
    expect((await row(key)).state).toBe('started');
    failQuery = { match: 'from ops.transfer where idempotency_key = any', error: conflict };
    expect((await refusal(send(100n))).code).toBe('PROVIDER_UNAVAILABLE');
  });
});

describe('mayStart', () => {
  const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
  const may = () => service.mayStart({ fromPartyId: a.party, toPartyId: b.party, createdAt: NOW }, new Date(NOW.getTime() + 1_000));
  it('both accounts open and T1 for both', async () => {
    expect(await may()).toBe('ok');
    for (const p of [a, b]) {
      noT1.add(p.party);
      expect(await may()).toBe('refused');
      noT1.delete(p.party);
      for (const s of ['closed', 'pending'] as const) {
        users.set(p.party, s);
        expect(await may()).toBe('refused');
      }
      users.set(p.party, 'active');
    }
  });
  it('a recovery: ended before the send is ok; made after it, or still in its hold, is not', async () => {
    const set = (createdAt: string, until: string) => restrictions.set(a.party, { partyId: a.party, reason: 'otp_recovery', createdAt, until });
    set(at(-10_000), at(-5_000));
    expect(await may()).toBe('ok');
    set(at(500), at(600));
    expect(await may()).toBe('recovery');
    set(at(-10_000), at(5_000));
    expect(await may()).toBe('recovery');
  });
});

/** The one answer for a send, or an enrolment, that is not the caller's to see. */
const NO_SEND = { code: 'NOT_FOUND', message: 'Send not found', extra: {} };
const notFound = async (p: Promise<unknown>) => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  if (!(e instanceof DomainError)) throw new Error(`expected a refusal, got ${String(e)}`);
  expect({ code: e.code, message: e.message, extra: e.extra }).toEqual(NO_SEND);
};
/** What `release` (T-1736) does before its move: `held` to `started` under the row lock. */
const release = (sendId: string) => db.transaction(async (tx) => (await lockSend(tx, sendId))?.state === 'held' && moveSend(tx, sendId, 'held', 'started', { now: NOW }));
const later = new Date(NOW.getTime() + 60_000);

describe('TST-PAY-003: the sender cancels a held send (T-1924)', () => {
  it('gives the limit and the plan usage back once, calls no bank, and a repeat is the same answer', async () => {
    await member();
    await db.query(`update ops.risk_limit set p2p_monthly_minor = 20000 where currency = 'USD'`);
    const key = newKey();
    const held = await send(20_000n, key, { note: 'rent' });
    expect((await refusal(send())).code).toBe('LIMIT_EXCEEDED');
    sim.calls = [];
    flags.clear();

    const cancelled = await service.cancel(a.party, held.id, later);
    expect(cancelled).toEqual({ id: held.id, toPartyId: b.party, state: 'cancelled', amount: money(20_000n, 'USD'), createdAt: NOW, note: 'rent' });
    expect(await row(key)).toMatchObject({ state: 'cancelled', endedAt: later });
    expect((await row(key)).failureCode).toBeUndefined();
    expect(await service.cancel(a.party, held.id, new Date(later.getTime() + 1_000))).toEqual(cancelled);
    expect((await row(key)).endedAt).toEqual(later);
    expect([await usage(key), await usage(key, ':return'), sim.calls]).toEqual([1, 1, []]);

    flags.set('p2p.enabled', true);
    flags.set('wallet.perDiem', true);
    expect((await send(20_000n)).state).toBe('held');
    expect((await refusal(send())).code).toBe('LIMIT_EXCEEDED');
  });

  it('a send cancelled for a recovery hold is answered as it is', async () => {
    const key = newKey();
    const held = await send(20_000n, key);
    await endHeldSend(deps, held.id, 'cancelled', 'RECOVERY_HOLD', NOW);
    expect(await service.cancel(a.party, held.id, later)).toMatchObject({ state: 'cancelled', failureCode: 'RECOVERY_HOLD' });
  });

  it('a cancel and a release at the same moment: the release gets the row first, and the cancel is 409', async () => {
    await member();
    const key = newKey();
    const held = await send(20_000n, key);
    // The cancel has read the row as `held` when the release takes it.
    const [cancelled, released] = await Promise.all([refusal(service.cancel(a.party, held.id, later)), release(held.id)]);
    expect([cancelled.code, released]).toEqual(['IDEMPOTENCY_CONFLICT', true]);
    expect([(await row(key)).state, await usage(key, ':return')]).toEqual(['started', 0]);
  });

  it('a cancel and a release at the same moment: the cancel gets the row first, and nothing is released', async () => {
    await member();
    const key = newKey();
    const held = await send(20_000n, key);
    let released: Promise<boolean> | undefined;
    deps.limits = {
      planFor: (p) => limits.planFor(p),
      admitPerDiem: (...args) => limits.admitPerDiem(...args),
      giveBack: (k, tx) => {
        // Asked for while the cancel's transaction is open.
        released = release(held.id);
        return limits.giveBack(k, tx);
      },
    };
    expect((await service.cancel(a.party, held.id, later)).state).toBe('cancelled');
    expect(await released).toBe(false);
    expect([(await row(key)).state, await usage(key, ':return')]).toEqual(['cancelled', 1]);
  });

  const past: readonly (readonly [string, () => void])[] = [
    ['pending', () => void (sim.onMove = () => new MemberAccountError('PROVIDER_UNAVAILABLE', 'down'))],
    ['settled', () => undefined],
    ['failed', () => void (sim.onMove = () => ({ status: 'rejected', reason: 'INSUFFICIENT_FUNDS' }) as MoveResult)],
    ['returned', () => void (sim.onMove = (k) => (k.endsWith(':in') ? ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' } as MoveResult) : undefined))],
    ['in_review', () => void (sim.onMove = (k) => (k.endsWith(':out') ? undefined : ({ status: 'rejected', reason: 'ACCOUNT_FROZEN' } as MoveResult)))],
  ];
  it.each(past)('a %s send is 409 and is not changed', async (state, arrange) => {
    await member();
    arrange();
    const key = newKey();
    expect((await send(2_500n, key)).state).toBe(state);
    const before = [await row(key), await usage(key, ':return')];
    sim.calls = [];
    expect((await refusal(service.cancel(a.party, (await row(key)).id, later))).code).toBe('IDEMPOTENCY_CONFLICT');
    expect([await row(key), await usage(key, ':return')]).toEqual(before);
    expect(sim.calls).toEqual([]);
  });

  it('a held send that was ended unsent is 409', async () => {
    const held = await send(20_000n);
    await endHeldSend(deps, held.id, 'failed', 'NOT_SENT', NOW);
    expect((await refusal(service.cancel(a.party, held.id, later))).code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('a database that does not answer refuses nothing and ends nothing', async () => {
    await member();
    const key = newKey();
    const held = await send(20_000n, key);
    const lost = new DatabaseUnavailableError(new Error('lost'));
    for (const match of ['ops.per_diem_send where id = $1', 'ops.per_diem_send where id = $1 for update']) {
      failQuery = { match, error: lost };
      await expect(service.cancel(a.party, held.id, later)).rejects.toBe(lost);
    }
    failQuery = { match: 'from org.member', error: lost };
    await expect(service.get(a.party, a.enrolment, held.id)).rejects.toBe(lost);
    await expect(service.list(a.party, a.enrolment)).rejects.toBe(lost);
    failQuery = undefined;
    expect([(await row(key)).state, await usage(key, ':return')]).toEqual(['held', 0]);
  });
});

describe('the sender reads their own sends (T-1924)', () => {
  it('get and list answer the views of the send, with no party, enrolment or vendor id and no bank call', async () => {
    names.set(b.party, 'Dov L.');
    const key = newKey();
    const made = await send(2_500n, key, { note: 'lunch' });
    // A settled send ends "new", so this one runs at once too.
    const second = await send(20_000n, newKey(), {}, later);
    sim.calls = [];
    flags.clear();
    expect(await service.get(a.party, a.enrolment, made.id)).toEqual(made);
    const listed = await service.list(a.party, a.enrolment);
    expect(listed).toEqual([second, made]);
    expect(await service.get(a.party, a.enrolment.toUpperCase(), made.id.toUpperCase())).toEqual(made);
    expect(sim.calls).toEqual([]);
    // T-1960: the recipient is named by id, as `toPartyId` and nowhere else.
    expect([made, ...listed, await service.get(a.party, a.enrolment, made.id)].map((s) => s.toPartyId)).toEqual([b.party, b.party, b.party, b.party]);
    const text = JSON.stringify(listed, (k, v: unknown) => (k === 'toPartyId' ? undefined : typeof v === 'bigint' ? v.toString() : v));
    const r = await row(key);
    for (const hidden of [a.party, b.party, a.enrolment, b.enrolment, a.account, b.account, r.workflowId, key]) expect(text).not.toContain(hidden);
  });

  it('after the enrolment ended the sends are still read, and a held one cancelled', async () => {
    const held = await send(20_000n);
    await db.query(`update org.member set status = 'removed' where id = $1`, [a.enrolment]);
    expect(await service.list(a.party, a.enrolment)).toEqual([held]);
    expect(await service.get(a.party, a.enrolment, held.id)).toEqual(held);
    expect((await service.cancel(a.party, held.id, later)).state).toBe('cancelled');
  });

  it('every 404 is the one answer: another member, the recipient, an unknown id, the wrong enrolment', async () => {
    const key = newKey();
    const held = await send(20_000n, key);
    const inst = (await db.query<{ institution_id: string }>('select institution_id from org.member where id = $1', [a.enrolment])).rows[0]!.institution_id;
    const other = await person(inst);
    const second = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [second, inst, a.party]);
    for (const who of [b, other]) {
      await notFound(service.cancel(who.party, held.id, later));
      await notFound(service.get(who.party, who.enrolment, held.id));
      await notFound(service.get(who.party, a.enrolment, held.id));
      await notFound(service.list(who.party, a.enrolment));
      expect(await service.list(who.party, who.enrolment)).toEqual([]);
    }
    for (const id of [uuidv7(NOW), 'not-an-id']) {
      await notFound(service.cancel(a.party, id, later));
      await notFound(service.get(a.party, a.enrolment, id));
    }
    for (const enrolment of [b.enrolment, randomUUID(), 'not-an-id']) {
      await notFound(service.get(a.party, enrolment, held.id));
      await notFound(service.list(a.party, enrolment));
    }
    // The caller's own second enrolment: its list is empty, and the send of the first is not read through it.
    expect(await service.list(a.party, second)).toEqual([]);
    await notFound(service.get(a.party, second, held.id));
    expect([(await row(key)).state, await usage(key, ':return')]).toEqual(['held', 0]);
  });

  it('51 sends answer 50, newest first, with one names query', async () => {
    names.set(b.party, 'Dov L.');
    const ids: string[] = [];
    for (let i = 0; i < 51; i++) {
      const at = new Date(NOW.getTime() + i * 1_000);
      const s = await db.transaction((tx) =>
        insertSend(tx, mintSendIds(at), { fromPartyId: a.party, idempotencyKey: newKey(), senderEnrolmentId: a.enrolment, recipientEnrolmentId: b.enrolment, toPartyId: b.party, amount: money(100n, 'USD'), market: 'IL', state: 'started', now: at }),
      );
      ids.unshift(s.id);
    }
    const asked: (readonly string[])[] = [];
    const getMany = deps.displayNames.getMany;
    deps.displayNames = { getMany: (p) => (asked.push(p), getMany(p)) };
    const listed = await service.list(a.party, a.enrolment);
    expect(listed.map((s) => s.id)).toEqual(ids.slice(0, 50));
    expect(listed.every((s) => s.recipientName === 'Dov L.' && s.state === 'pending')).toBe(true);
    expect(asked).toHaveLength(1);
    namesFail = true;
    expect((await service.list(a.party, a.enrolment)).map((s) => s.recipientName)).toEqual(Array(50).fill(undefined));
  });
});

describe('a recipient whose account is closed is not named (T-2058)', () => {
  /** The account row of a party, as closure leaves it. Erasure is a later, separate step, so the display name is still set. */
  const closeAccount = (party: string) =>
    db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'closed', $4)`, [party, randomBytes(32), randomBytes(8), NOW]);
  const other = async () => person((await raw.query<{ i: string }>('select institution_id as i from org.member where id = $1', [a.enrolment])).rows[0]!.i);
  /** Every name read from here on. */
  const nameReads = () => {
    const asked: (readonly string[])[] = [];
    const getMany = deps.displayNames.getMany;
    deps.displayNames = { getMany: (p) => (asked.push(p), getMany(p)) };
    return asked;
  };

  it('TST-WAL-008: the list, one send, the replay, the key and its closing keep the send and leave the name out; an open recipient is named', async () => {
    const c = await other();
    names.set(b.party, 'Dov L.');
    names.set(c.party, 'Avi K.');
    const key = newKey();
    const sent = await send(2_500n, key, { note: 'lunch' });
    const second = await send(100n, newKey(), { toPartyId: c.party }, new Date(NOW.getTime() + 1_000));
    await closeAccount(b.party);
    const { recipientName, ...rest } = sent;
    expect(recipientName).toBe('Dov L.');
    const asked = nameReads();
    const listed = await service.list(a.party, a.enrolment);
    expect(listed).toStrictEqual([{ ...second, recipientName: 'Avi K.' }, rest]);
    expect(asked).toEqual([[c.party]]);
    asked.length = 0;
    expect(await service.get(a.party, a.enrolment, sent.id)).toStrictEqual(rest);
    expect(await service.replay(a.party, a.enrolment, body(2_500n, { note: 'lunch' }), key)).toStrictEqual(rest);
    expect(await service.keyState(a.party, key)).toStrictEqual(rest);
    expect(await service.close(a.party, key)).toStrictEqual(rest);
    expect(asked.flat()).toEqual([]);
  });

  it('TST-WAL-008: a cancelled held send to a closed recipient has no name', async () => {
    names.set(b.party, 'Dov L.');
    const held = await send(20_000n);
    expect(held).toMatchObject({ state: 'held', recipientName: 'Dov L.' });
    await closeAccount(b.party);
    const cancelled = await service.cancel(a.party, held.id, new Date(NOW.getTime() + 1_000));
    expect(cancelled).toMatchObject({ id: held.id, toPartyId: b.party, state: 'cancelled' });
    expect(cancelled).not.toHaveProperty('recipientName');
  });

  it('TST-WAL-008: a list reads the statuses once and the names once', async () => {
    names.set(b.party, 'Dov L.');
    await send(100n);
    await send(200n, newKey(), {}, new Date(NOW.getTime() + 1_000));
    const asked = nameReads();
    let statuses = 0;
    deps.db = { ...db, query: (text, params) => ((statuses += text.includes("status::text = 'closed'") ? 1 : 0), db.query(text, params)) } as Database;
    expect((await service.list(a.party, a.enrolment)).map((s) => s.recipientName)).toEqual(['Dov L.', 'Dov L.']);
    expect([statuses, asked.length]).toEqual([1, 1]);
  });

  it('TST-PAY-001: statuses that cannot be read leave the send answered without a name, and no name is read', async () => {
    names.set(b.party, 'Dov L.');
    const sent = await send();
    const asked = nameReads();
    failQuery = { match: "status::text = 'closed'", error: new Error('down') };
    const got = await service.get(a.party, a.enrolment, sent.id);
    expect(got).toMatchObject({ id: sent.id, state: 'settled' });
    expect(got).not.toHaveProperty('recipientName');
    expect((await service.list(a.party, a.enrolment))[0]).not.toHaveProperty('recipientName');
    expect(asked).toEqual([]);
  });
});
