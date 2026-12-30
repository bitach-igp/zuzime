// T-0624 keeping KYB current (TST-INS-013, TST-INS-014, REQ-INS-013, REQ-INS-014):
// - a potential match on the chair of an institution holding ₪1,000.00 with a ₪5,000.00 limit refuses a ₪500.00
//   payout and a ₪3,000.00 run, while a ₪800.00 run still pays; once compliance disposes of it as a false
//   positive, payouts open again and the next day's rescreen does not raise it again;
// - a medium-risk institution approved on 2024-10-01 reads approved_with_limits after the 2026-10-02 sweep, and
//   not after the 2026-09-30 one; a low-risk one approved the same day is not due;
// - running either job twice on a day writes nothing more; with the checks flag off the rescreen asks nothing.
// T-2115 (REQ-INS-013): the rescreen screens every name the record holds.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DomainError, uuidv7 } from '@zuz/domain';
import { KybSimulator, type KybPort } from '@zuz/ports';
import { generateSigningKey } from '@zuz/api/auth/tokens';
import { StaticFlags } from '@zuz/api/billing/capabilities';
import { createApp, type App } from '@zuz/api/app';
import { PostgresAllowanceActivities } from '@zuz/api/institutions/allowance/activities';
import { run } from '@zuz/api/institutions/allowance/workflow';
import { createRegistry } from '@zuz/api/registry';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import { decideKyb, verifiedPayoutAccount } from '@zuz/api/test-institution';
import { KybRefresh, KybRescreen } from './kyb-sweeps.ts';
import { approvalsAsGiven } from '@zuz/api/test-approvals';

let db: TestDatabase;
let app: App;
let activities: PostgresAllowanceActivities;
const NOW = new Date('2026-11-10T09:00:00Z');
const FINANCE = uuidv7(NOW);
const CHAIR = 'Rav Chair Example';
const CLEO = { partyId: uuidv7(NOW), role: 'compliance' };
/** The simulator, except that the chair has just been listed, and any name in `alsoListed`. */
let listed = false;
const alsoListed = new Set<string>();
const sim = new KybSimulator();
/** Runs while the provider is being asked. */
let meanwhile: ((names: readonly string[]) => Promise<unknown>) | undefined;
/** Names the provider answers with many sanctions matches. */
const flooded = new Set<string>();
const many = Array.from({ length: 60 }, (_, i) => ({ kind: 'sanctions' as const, list: 'OFAC SDN', score: 0.9, reference: `list-entry-${String(i).padStart(2, '0')}-${'x'.repeat(20)}` }));
const port: KybPort = {
  lookupEntity: (i) => sim.lookupEntity(i),
  exemptStatus: (i) => sim.exemptStatus(i),
  screen: async ({ names }) => {
    await meanwhile?.(names);
    const answers = await sim.screen({ names: names.map((n) => ((listed && n === CHAIR) || alsoListed.has(n) ? `Sanctioned ${n}` : n)) });
    return answers.map((a, i) => (flooded.has(names[i]!) ? { ...a, matches: many } : a));
  },
};
const rescreen = (flags = app.services.flags, at = NOW) => new KybRescreen(db, app.services.institutionKyb, flags, () => ({ port, provider: 'simulator' }), ['IL'], () => at).run();

const refusal = async (p: Promise<unknown>): Promise<DomainError> => {
  const e = await p.then(() => undefined, (x: unknown) => x);
  expect(e).toBeInstanceOf(DomainError);
  return e as DomainError;
};
const count = async (sql: string, params: unknown[]) => ((await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n);

async function institution(heldMinor: bigint): Promise<string> {
  const id = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [id]);
  const s = app.services;
  await s.ledger.post({ idempotencyKey: `fund:${id}:settle`, kind: 'deposit', effectiveAt: NOW, postings: [{ accountId: await s.accounts.systemAccount('partner_settlement', 'ILS'), currency: 'ILS', amountMinor: heldMinor }, { accountId: await s.accounts.institutionAccount(id, 'ILS'), currency: 'ILS', amountMinor: -heldMinor }], metadata: { institutionId: id } });
  return id;
}
async function schedule(inst: string, amountMinor: bigint): Promise<string> {
  const id = uuidv7();
  const party = uuidv7();
  await app.services.accounts.provisionMember(party);
  await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Student Example', $3, 'active')`, [uuidv7(), inst, party]);
  await db.query(`insert into org.allowance_schedule (id, institution_id, name, amount_minor, currency, cadence, member_filter, created_by) values ($1, $2, 'Weekly', $3, 'ILS', 'weekly', $4, $5)`, [id, inst, amountMinor.toString(), JSON.stringify([party]), FINANCE]);
  return id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  app = approvalsAsGiven(createApp({ db, registry: createRegistry('sim').registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, { 'institutions.money': true, 'payouts.nium': true, 'institutions.kyb.checks': true }) }));
  const s = app.services;
  activities = new PostgresAllowanceActivities(db, s.ledger, s.accounts, s.approvals, s.transfers, s.institutionCredit, () => NOW);
}, 60_000);
afterAll(async () => db.close());

describe('the daily sanctions rescreen (T-0624, TST-INS-013)', () => {
  it('a potential match on the chair suspends payouts and credit draws until disposed of; the institution\'s own money still runs allowances', async () => {
    const inst = await institution(100_000n);
    await decideKyb(db, inst, 'approved');
    await verifiedPayoutAccount(db, inst, 'IL620108000000099999999', 'Yeshivat Example');
    await db.query(`insert into org.staff (party_id, institution_id, role) values ($1, $2, 'finance')`, [FINANCE, inst]);
    const chair = await app.services.institutionKyb.addPerson(inst, { fullName: CHAIR, roles: ['board', 'control'] }, `chair-${inst}`, CLEO, NOW);
    // A ₪5,000.00 limit, set by two admins (REQ-INS-008).
    const proposed = await app.services.institutionCredit.propose({ idempotencyKey: `limit-${inst}`, institutionId: inst, limit: { minor: '500000', currency: 'ILS' }, reason: 'Board-approved credit line' }, { partyId: uuidv7(), role: 'admin' }, NOW);
    expect((await app.services.institutionCredit.approve(proposed.id, { partyId: uuidv7(), role: 'admin' }, NOW)).limit).toBeDefined();
    const payout = (key: string, minor = '50000') => app.services.payouts.request(inst, { payee: { iban: 'IL620108000000099999999', name: 'Yeshivat Example' }, amount: { minor, currency: 'ILS' }, reference: 'transfer to own account' }, key, NOW, { kind: 'institution', requestedBy: FINANCE, requesterRole: 'finance' });

    // The first rescreen of a record nobody screened writes a clear check for the yeshiva and its chair.
    listed = false;
    expect(await rescreen()).toMatchObject({ newMatches: 0, cleared: 2, failed: 0 });
    listed = true;
    expect(await rescreen()).toMatchObject({ newMatches: 1, cleared: 0 });
    const hit = (await app.services.institutionKyb.record(inst)).checks.find((c) => c.kind === 'sanctions' && c.personId === chair.id)!;
    expect(hit).toMatchObject({ result: 'hit', provider: 'simulator', detail: { rescreen: true, matches: [{ list: 'OFAC SDN', score: 0.92 }] } });

    expect(await refusal(payout(`po-${inst}-1`))).toMatchObject({ code: 'FEATURE_OFF', extra: { kyb: 'approved', capability: 'payouts', sanctionsMatches: [hit.id] } });
    expect(await refusal(run(activities, await schedule(inst, 300_000n), '2026-11-10', FINANCE))).toMatchObject({ code: 'INSUFFICIENT_FUNDS', extra: { creditClosed: true } });
    expect(await run(activities, await schedule(inst, 80_000n), '2026-11-10', FINANCE)).toMatchObject({ status: 'completed', paid: 1 });
    expect((await app.services.accounts.institutionBalance(inst, 'ILS')).minor).toBe(20_000n);

    // Twice on a day writes nothing more.
    const checks = await count('org.kyb_check where institution_id = $1', [inst]);
    expect(await rescreen()).toMatchObject({ newMatches: 0, cleared: 0 });
    expect(await count('org.kyb_check where institution_id = $1', [inst])).toBe(checks);

    // A false positive reopens payouts (₪100.00 of the ₪200.00 left), and tomorrow's rescreen, with the same answer, does not raise it again.
    await app.services.institutionKyb.dispose(hit.id, { outcome: 'false_positive', note: 'Different date of birth on the SDN entry' }, CLEO, NOW);
    expect((await payout(`po-${inst}-2`, '10000')).state).not.toBe('failed');
    expect(await rescreen(app.services.flags, new Date('2026-11-11T05:00:00Z'))).toMatchObject({ newMatches: 0 });
    expect(await count('org.kyb_check where institution_id = $1', [inst])).toBe(checks);
  });

  it('with an older open hit and a later clear, two rescreens with the same answer write nothing (T-1888, REQ-INS-013)', async () => {
    const inst = await institution(1n);
    await decideKyb(db, inst, 'approved');
    const kyb = app.services.institutionKyb;
    const record = (result: 'hit' | 'clear') => kyb.recordCheck(inst, { kind: 'sanctions', result, provider: 'simulator' }, undefined, NOW);
    const hit = await record('hit');
    await record('clear');
    listed = false;
    const checks = await count('org.kyb_check where institution_id = $1', [inst]);
    await rescreen();
    await rescreen(app.services.flags, new Date('2026-11-11T05:00:00Z'));
    expect(await count('org.kyb_check where institution_id = $1', [inst])).toBe(checks);
    expect(await kyb.openSanctionsMatches(inst)).toEqual([hit.id]);
  });

  it('a match under an earlier name suspends payouts, and is lifted only once every name is clear (T-2115)', async () => {
    const inst = await institution(1n);
    await decideKyb(db, inst, 'approved');
    const kyb = app.services.institutionKyb;
    for (const legalName of ['Earlier Name Example', 'Later Name Example']) await kyb.recordCheck(inst, { kind: 'identifier', result: 'clear', provider: 'simulator', detail: { legalName } }, undefined, NOW);
    const own = async () => (await kyb.record(inst)).checks.find((c) => c.kind === 'sanctions' && !c.personId)!;
    const dispose = (id: string) => kyb.dispose(id, { outcome: 'true_match', note: 'Confirmed' }, CLEO, NOW);
    listed = false;
    alsoListed.add('Earlier Name Example');
    alsoListed.add('Yeshivat Example');
    await rescreen();
    const first = await own();
    expect(first).toMatchObject({ result: 'hit', detail: { rescreen: true } });
    expect(first.detail['matches']).toHaveLength(2);
    expect(await app.services.kybGate.allows(inst, 'payouts')).toBe(false);
    await dispose(first.id);

    alsoListed.delete('Yeshivat Example');
    await rescreen();
    const second = await own();
    expect(second.result).toBe('hit');
    expect(second.id).not.toBe(first.id);
    expect(await kyb.openSanctionsMatches(inst)).toContain(first.id);
    await dispose(second.id);

    alsoListed.clear();
    await rescreen();
    expect((await own()).result).toBe('clear');
    expect(await kyb.openSanctionsMatches(inst)).toEqual([]);
    expect(await app.services.kybGate.allows(inst, 'payouts')).toBe(true);
  });

  it('the rows of one institution\'s rescreen are written together or not at all (T-2115)', async () => {
    const inst = await institution(1n);
    await decideKyb(db, inst, 'approved');
    await app.services.institutionKyb.addPerson(inst, { fullName: 'Rav Together Example', roles: ['board'] }, `together-${inst}`, CLEO, NOW);
    await db.query(`create or replace function public.t2115_fail() returns trigger language plpgsql as $$ begin raise exception 't2115 injected'; end $$`);
    await db.query(`create trigger t2115_fail before insert on org.kyb_check for each row when (new.person_id is not null and new.institution_id = '${inst}') execute function public.t2115_fail()`);
    try {
      await expect(rescreen()).rejects.toThrow('t2115 injected');
    } finally {
      await db.query('drop trigger t2115_fail on org.kyb_check');
    }
    expect(await count('org.kyb_check where institution_id = $1', [inst])).toBe(0);
  });

  /** Two approved institutions with names of their own, in the order the rescreen takes them. */
  async function pair(tag: string): Promise<[{ id: string; name: string }, { id: string; name: string }]> {
    const ids = [await institution(1n), await institution(1n)].sort();
    const out = [] as { id: string; name: string }[];
    for (const [i, id] of ids.entries()) {
      const name = `${tag} School ${i}`;
      await db.query('update org.institution set name = $1 where id = $2', [name, id]);
      await decideKyb(db, id, 'approved');
      out.push({ id, name });
    }
    return out as [{ id: string; name: string }, { id: string; name: string }];
  }
  const sanctions = async (inst: string) => (await app.services.institutionKyb.record(inst)).checks.filter((c) => c.kind === 'sanctions' && !c.personId);
  const nameRun = (inst: string, legalName: string) => app.services.institutionKyb.recordCheck(inst, { kind: 'identifier', result: 'clear', provider: 'simulator', detail: { legalName } }, undefined, NOW);

  it('a name recorded while the rescreen was asking is screened before anything is written (T-2115)', async () => {
    const [{ id, name }] = await pair('Arriving');
    alsoListed.add('Arrived Name Example');
    meanwhile = async (names) => {
      if (names.includes(name) && !names.includes('Arrived Name Example')) await nameRun(id, 'Arrived Name Example');
    };
    expect(await rescreen()).toMatchObject({ failed: 0 });
    meanwhile = undefined;
    expect(await sanctions(id)).toMatchObject([{ result: 'hit' }]);
    expect(await count(`org.kyb_check where institution_id = $1 and kind = 'sanctions'`, [id])).toBe(1);
    alsoListed.clear();
  });

  it('an institution whose names keep changing is counted as failed, with nothing written, and the others are screened (T-2115)', async () => {
    const [first, later] = await pair('Changing');
    let n = 0;
    meanwhile = async (names) => {
      if (names.includes(first.name)) await nameRun(first.id, `Changed Name ${(n += 1)}`);
    };
    expect(await rescreen()).toMatchObject({ failed: 1 });
    meanwhile = undefined;
    expect(await sanctions(first.id)).toEqual([]);
    expect(await sanctions(later.id)).toMatchObject([{ result: 'clear' }]);
  });

  it('many matches are all kept, their references cut to what evidence_ref holds, and the later institutions are screened (T-2115)', async () => {
    const [first, later] = await pair('Flooded');
    flooded.add(first.name);
    alsoListed.add(later.name);
    await rescreen();
    const [hit] = await sanctions(first.id);
    expect(hit!.detail['matches']).toHaveLength(60);
    expect(hit!.evidenceRef!.length).toBeLessThanOrEqual(500);
    expect(await sanctions(later.id)).toMatchObject([{ result: 'hit' }]);
    // The same answer writes nothing, however much of it evidence_ref holds.
    expect(await rescreen()).toMatchObject({ newMatches: 0, cleared: 0 });
    flooded.clear();
    alsoListed.clear();
  });

  it('a failure writing one institution\'s rows leaves the later ones screened, and the run still fails (T-2115)', async () => {
    const [first, later] = await pair('Failing');
    await db.query(`create or replace function public.t2115_fail() returns trigger language plpgsql as $$ begin raise exception 't2115 injected'; end $$`);
    await db.query(`create trigger t2115_fail before insert on org.kyb_check for each row when (new.institution_id = '${first.id}') execute function public.t2115_fail()`);
    try {
      await expect(rescreen()).rejects.toThrow('t2115 injected');
    } finally {
      await db.query('drop trigger t2115_fail on org.kyb_check');
    }
    expect(await sanctions(first.id)).toEqual([]);
    expect(await sanctions(later.id)).toMatchObject([{ result: 'clear' }]);
  });

  it('with the checks flag off it asks the provider nothing', async () => {
    expect(await rescreen(new StaticFlags())).toMatchObject({ institutions: 0, skipped: 'flag_off' });
  });
});

describe('KybService.peopleAndChecks (cleanup: the rescreen reads only what it uses)', () => {
  it('answers the people and checks of record() in fewer queries, and refuses an unknown institution alike', async () => {
    const inst = await institution(1n);
    const kyb = app.services.institutionKyb;
    await kyb.addPerson(inst, { fullName: 'Rav Narrow Example', roles: ['board', 'control'] }, `narrow-${inst}`, CLEO, NOW);
    await rescreen();
    const spy = vi.spyOn(db, 'query');
    const queries = async (f: () => Promise<unknown>): Promise<number> => {
      spy.mockClear();
      await f();
      return spy.mock.calls.length;
    };
    const full = await kyb.record(inst);
    const before = await queries(() => kyb.record(inst));
    const narrow = await kyb.peopleAndChecks(inst);
    const after = await queries(() => kyb.peopleAndChecks(inst));
    spy.mockRestore();
    expect(narrow).toEqual({ people: full.people, checks: full.checks });
    expect(after).toBeLessThan(before);
    const missing = uuidv7();
    expect(await refusal(kyb.record(missing))).toMatchObject({ code: 'NOT_FOUND' });
    expect(await refusal(kyb.peopleAndChecks(missing))).toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('the institutions of each market the worker is told to cover (T-2298, TST-INS-022)', () => {
  /** An approved US institution. */
  const usInstitution = async () => {
    const id = await institution(1n);
    await db.query(`update org.institution set market = 'US' where id = $1`, [id]);
    await db.query(`insert into org.kyb_decision (id, institution_id, status, risk, reasons, decided_by, decided_at) values ($1, $2, 'approved', 'medium', '{}', $3, '2024-10-01T08:00:00Z')`, [uuidv7(), id, CLEO.partyId]);
    return id;
  };

  it("the rescreen reads a US institution only with US in the list, through the US market's port and under its provider's name", async () => {
    listed = false;
    const id = await usInstitution();
    const screens = { IL: 0, US: 0 };
    const kybOf = (m: 'IL' | 'US') => ({ port: { ...port, screen: (i: Parameters<KybPort['screen']>[0]) => ((screens[m] += 1), port.screen(i)) }, provider: `kyb-${m}` });
    const sweep = (markets: readonly ('IL' | 'US')[]) => new KybRescreen(db, app.services.institutionKyb, app.services.flags, kybOf, markets, () => NOW).run();
    const alone = await sweep(['IL']);
    expect(screens.US).toBe(0);
    expect(await count('org.kyb_check where institution_id = $1', [id])).toBe(0);
    expect(await sweep(['IL', 'US'])).toMatchObject({ institutions: alone.institutions + 1, failed: 0 });
    expect(screens.US).toBe(1);
    expect((await app.services.institutionKyb.record(id)).checks.map((c) => [c.kind, c.result, c.provider])).toEqual([['sanctions', 'clear', 'kyb-US']]);
  });

  it('the refresh runs once for the whole club, so it covers a US institution whatever the list is', async () => {
    const id = await usInstitution();
    await new KybRefresh(app.services.institutionKyb, () => NOW).run(NOW);
    expect(await app.services.institutionKyb.current(id)).toMatchObject({ status: 'approved_with_limits', reasons: ['refresh_overdue'] });
  });
});

describe('the KYB refresh sweep (T-0624, TST-INS-014)', () => {
  it('a medium-risk approval from 2024-10-01 drops to approved with limits on 2026-10-02, once; a low-risk one is not due', async () => {
    const approvedOn = async (risk: 'low' | 'medium') => {
      const id = await institution(1n);
      await db.query(`insert into org.kyb_decision (id, institution_id, status, risk, reasons, decided_by, decided_at) values ($1, $2, 'approved', $3, '{}', $4, '2024-10-01T08:00:00Z')`, [uuidv7(), id, risk, CLEO.partyId]);
      return id;
    };
    const medium = await approvedOn('medium');
    const low = await approvedOn('low');
    const sweep = new KybRefresh(app.services.institutionKyb, () => NOW);
    await sweep.run(new Date('2026-09-30T05:00:00Z'));
    expect((await app.services.institutionKyb.current(medium)).status).toBe('approved');
    await sweep.run(new Date('2026-10-02T05:00:00Z'));
    expect(await app.services.institutionKyb.current(medium)).toMatchObject({ status: 'approved_with_limits', risk: 'medium', reasons: ['refresh_overdue'] });
    expect((await app.services.institutionKyb.current(low)).status).toBe('approved');
    // Credit closes with it; payouts and allowances stay open (ADR-017).
    expect(await app.services.kybGate.allows(medium, 'credit')).toBe(false);
    expect(await app.services.kybGate.allows(medium, 'payouts')).toBe(true);
    // Twice on a day, or again the next day, writes nothing more.
    const decisions = await count('org.kyb_decision where institution_id = $1', [medium]);
    expect(await sweep.run(new Date('2026-10-02T06:00:00Z'))).toEqual({ lapsed: 0 });
    await sweep.run(new Date('2026-10-03T05:00:00Z'));
    expect(await count('org.kyb_decision where institution_id = $1', [medium])).toBe(decisions);
    expect((await app.services.audit.list(medium, 5)).find((e) => e.action === 'institution.kyb.decide')).toMatchObject({ actorRole: 'system', payload: { from: 'approved', to: 'approved_with_limits' } });
  });
});
