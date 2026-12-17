// T-0032: the seed makes every persona through the running demo stack's API and panel, and is idempotent:
// a second run against the same database writes no transfer and no journal, prints the same table, and
// every persona can still sign in with its seeded passkey. T-0034: with the console's staff key it also
// onboards the yeshiva through /admin/*, grants both finance personas with two admins, and imports the
// roster; a rerun makes no second institution, grant or import. T-0531: every persona has the name others see. T-0625: its KYB checks run against the
// KybPort simulator, and its own bank account is recorded by one compliance member and approved by another.
// T-0626: three student personas accept their roster invites from the panel's outbox and are active at once.
// T-0929: the demo's eSIM price rule goes through the admin API, and the catalogue lists the priced plans.
// T-0933: a demo plan per market is proposed and approved by two finance staff, and Ben funds Dana's membership.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, type JWK } from 'jose';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';
import type { PasskeyAuthenticationOptions } from '@zuz/ports';
import { ApiError, createClient } from '@zuz/sdk';
import { startDev, type RunningDev } from './dev.ts';
import { deviceIdOf, INSTITUTION, passkeyOf, PERSONAS } from './personas.ts';
import { formatTable, seed, seedRecipientProfile, type SeededPersona, type SeedTarget } from './seed.ts';

let db: TestDatabase;
let dev: RunningDev;
let target: SeedTarget;

const count = async (table: string): Promise<number> => ((await db.query(`select count(*)::int as n from ${table}`)).rows[0] as { n: number }).n;
const byKey = (rows: readonly SeededPersona[], key: string): SeededPersona => rows.find((r) => r.persona.key === key)!;

beforeAll(async () => {
  db = await createTestDatabase();
  // The pair .env.local-staff holds: the API trusts the public half, the seed signs with the private one.
  const pair = await generateKeyPair('ES256', { extractable: true });
  const staffJwks = JSON.stringify({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'local-staff-1', alg: 'ES256', use: 'sig' }] });
  dev = await startDev({ APP_ENV: 'development', DATABASE_URL: 'postgres://demo@localhost/unused', STAFF_JWKS: staffJwks }, { db, schedule: false, ports: { api: 0, panel: 0 } });
  target = { apiUrl: `http://127.0.0.1:${dev.apiPort}`, panelUrl: `http://127.0.0.1:${dev.panelPort}`, staffKey: { jwk: (await exportJWK(pair.privateKey)) as JWK, kid: 'local-staff-1' }, staff: { db, pii: dev.pii, appEnv: 'development' } };
}, 60_000);
afterAll(async () => {
  await dev?.shutdown();
  await db?.close();
});

describe('demo seed (T-0032)', () => {
  it('makes every persona through the API, and a second run makes nothing new and prints the same table', async () => {
    const first = (await seed(target)).personas;
    const transfers = await count('ops.transfer');
    const journals = await count('ledger.journal');
    const loads = PERSONAS.reduce((n, p) => n + p.loads.length, 0);
    expect(transfers).toBe(loads);

    expect(byKey(first, 'dana')).toMatchObject({ kyc: 'T2', usd: 50_000n, ils: 0n, card: 'active' });
    expect(byKey(first, 'noa')).toMatchObject({ kyc: 'T2', usd: 10_000n, ils: 500_000n });
    expect(byKey(first, 'maya')).toMatchObject({ kyc: 'T1', ils: 100_000n, card: 'none' });
    expect(byKey(first, 'eli')).toMatchObject({ kyc: 'T1', usd: 0n, ils: 0n });
    expect(byKey(first, 'tamar')).toMatchObject({ kyc: 'T2', usd: 20_000n, card: 'active' });
    expect(byKey(first, 'ruth')).toMatchObject({ kyc: 'T1', usd: 3_000n, ils: 0n, card: 'none' });
    expect(new Set(first.map((r) => r.partyId)).size).toBe(PERSONAS.length);
    // T-0531: each persona carries the name others see; Avi reads "Avi E.", and a rerun leaves it as it was.
    const named = await dev.app.services.displayNames.get(byKey(first, 'avi').partyId);
    expect(named).toMatchObject({ displayName: 'Avi E.' });

    const second = await seed(target);
    expect(await count('ops.transfer')).toBe(transfers);
    expect(await count('ledger.journal')).toBe(journals);
    expect(await dev.app.services.displayNames.get(byKey(first, 'avi').partyId)).toEqual(named);
    expect(await count('identity.member_display_name')).toBe(PERSONAS.length);
    expect(formatTable(second)).toBe(formatTable({ ...second, personas: first }));
  }, 120_000);

  it('each persona signs in with its seeded passkey as the party the seed made', async () => {
    const rows = (await seed(target)).personas;
    const anon = createClient({ baseUrl: target.apiUrl });
    for (const p of PERSONAS) {
      const deviceId = deviceIdOf(p);
      const { options } = await anon.post('/auth/passkeys/authenticate', { body: { deviceId } });
      const response = (await (await passkeyOf(p)).authenticate(options as unknown as PasskeyAuthenticationOptions)) as unknown as Record<string, never>;
      const { tokens } = await anon.post('/auth/passkeys/authenticate', { body: { deviceId, response } });
      const principal = await dev.app.services.tokens.verifyAccess(tokens!.accessToken);
      expect(principal.partyId).toBe(byKey(rows, p.key).partyId);
    }
  }, 60_000);

  it('every persona has the recipient profile the member app asks for after sign-in, set once (T-1666)', async () => {
    const rows = (await seed(target)).personas;
    const stored = await db.query<{ party_id: string; category: string }>('select party_id, category from identity.recipient_profile');
    expect(stored.rows.map((r) => r.party_id).sort()).toEqual(rows.map((r) => r.partyId).sort());
    expect(new Set(stored.rows.map((r) => r.category))).toEqual(new Set(['other']));
    const history = await count('identity.recipient_profile_history');
    expect(history).toBe(PERSONAS.length);
    await seed(target);
    expect(await count('identity.recipient_profile_history')).toBe(history);
    // Through the API as the member app reads it: a set category is what lets sign-in land on Home (routeIfProfileUnset).
    const dana = PERSONAS.find((p) => p.key === 'dana')!;
    const anon = createClient({ baseUrl: target.apiUrl });
    const deviceId = deviceIdOf(dana);
    const { options } = await anon.post('/auth/passkeys/authenticate', { body: { deviceId } });
    const response = (await (await passkeyOf(dana)).authenticate(options as unknown as PasskeyAuthenticationOptions)) as unknown as Record<string, never>;
    const { tokens } = await anon.post('/auth/passkeys/authenticate', { body: { deviceId, response } });
    const member = createClient({ baseUrl: target.apiUrl, getAccessToken: () => tokens!.accessToken });
    expect((await member.get('/me/recipient-profile')).category).toBe('other');
  }, 120_000);

  it('prints no token, and says nothing is left unseeded now that Ben funds Dana', async () => {
    const table = formatTable(await seed(target));
    expect(table).not.toMatch(/eyJ|rt_|su_|otps_/);
    expect(table).toContain('Not seeded: nothing');
    expect(table).toContain('REC-14');
  }, 60_000);
});

describe('demo yeshiva (T-0034)', () => {
  it('onboards the yeshiva once, with both finance personas granted by two admins and the roster imported', async () => {
    const { personas, institution, catalogue } = await seed(target);
    expect(catalogue).toEqual({ rule: 'active', esimPlans: 3 });
    expect(institution).toMatchObject({ name: INSTITUTION.name, finance: ['rivka', 'shimon'], rosterStatus: 'committed', rosterRows: 3 });
    expect(await count('org.institution')).toBe(1);
    expect(await count('org.roster_import')).toBe(1);
    expect(await count("ops.approval_request where kind = 'staff_grant' and status = 'approved'")).toBe(2);
    expect(await count('org.member')).toBe(3);
    // Each student followed their invite and, already past T1, is active on the roster as themself (T-0626).
    expect(institution!.students).toEqual([{ key: 'noa', status: 'active' }, { key: 'maya', status: 'active' }, { key: 'eli', status: 'active' }]);
    const members = await db.query<{ member_party_id: string; status: string }>('select member_party_id, status from org.member order by row_number');
    expect(members.rows).toEqual(['noa', 'maya', 'eli'].map((k) => ({ member_party_id: byKey(personas, k).partyId, status: 'active' })));
    expect(await dev.app.services.invites.funnel(institution!.id)).toEqual({ invited: 0, verified: 0, active: 3, declined: 0, total: 3 });
    const rivka = byKey(personas, 'rivka').partyId;
    expect((await dev.app.services.identity.findUser(rivka))!.roles).toEqual(['member', 'org_finance']);
    const grants = await dev.app.services.audit.list(rivka, 10);
    expect(grants.find((e) => e.action === 'institution.staff.grant')!.payload).toMatchObject({ role: 'finance', institutionId: institution!.id });
    // Its KYB is approved (T-0621), with Rivka at T2 as its control person, so its money flows are open.
    expect(byKey(personas, 'rivka').kyc).toBe('T2');
    expect(await dev.app.services.institutionKyb.current(institution!.id)).toMatchObject({ status: 'approved', risk: 'low' });
    expect((await dev.app.services.institutionKyb.record(institution!.id)).people).toEqual([expect.objectContaining({ partyId: rivka, roles: ['control', 'signatory'] })]);
    // Its checks came from the KybPort simulator, and its own bank account is active (T-0625), so it can withdraw.
    expect((await dev.app.services.institutionKyb.record(institution!.id)).checks.find((c) => c.kind === 'identifier')).toMatchObject({ provider: 'simulator', result: 'clear', detail: { registeredName: INSTITUTION.name } });
    expect(await dev.app.services.payoutAccounts.active(institution!.id)).toEqual({ iban: INSTITUTION.payoutIban, holderName: INSTITUTION.name });

    await seed(target);
    expect(await count('org.institution')).toBe(1);
    expect(await count('org.roster_import')).toBe(1);
    expect(await count("ops.approval_request where kind = 'staff_grant'")).toBe(2);
    expect(await count('org.kyb_decision')).toBe(1);
    expect(await count('org.payout_account')).toBe(1);
    expect(await count('org.kyb_check')).toBe(7);
    expect(await count("org.invite where status = 'accepted'")).toBe(3);
    // T-0929: the demo's eSIM rule, proposed and approved through the admin API by two finance staff, prices the
    // simulator's Israel plans; a rerun proposes nothing new.
    expect(await count('addons.price_rule')).toBe(1);
    const plans = await db.query<{ vendor_sku: string; cost_minor: string; price_minor: string }>(`select vendor_sku, cost_minor::text, price_minor::text from addons.catalogue_item where kind = 'esim' and active order by vendor_sku`);
    expect(plans.rows).toEqual([
      { vendor_sku: 'IL-10GB-30D', cost_minor: '1600', price_minor: '2099' },
      { vendor_sku: 'IL-20GB-30D', cost_minor: '2600', price_minor: '3299' },
      { vendor_sku: 'IL-5GB-30D', cost_minor: '950', price_minor: '1199' },
    ]);
    expect(formatTable(await seed(target))).toContain(`Institution: ${INSTITUTION.name} (IL) ${institution!.id}`);
  }, 120_000);

  it('a demo plan per market goes through two finance staff, and Ben funds Dana on the US one, once (T-0933)', async () => {
    const { personas, plans, funding, staff } = await seed(target);
    const finance1 = staff!['staff-finance-1']!;
    expect(plans).toEqual([
      { planCode: 'demo-club-il', version: 1, state: 'active' },
      { planCode: 'demo-club-us', version: 1, state: 'active' },
    ]);
    expect(funding).toEqual({ funder: 'ben', member: 'dana', planCode: 'demo-club-us', planVersion: 1, status: 'active' });
    const rows = await db.query<{ market: string; currency: string; price_minor: string; proposed_by: string; state: string }>(`select market, currency, price_minor::text, proposed_by, state from billing.plan_version where plan_code like 'demo-club-%' order by plan_code`);
    expect(rows.rows).toEqual([
      { market: 'IL', currency: 'ILS', price_minor: '18000', proposed_by: finance1, state: 'active' },
      { market: 'US', currency: 'USD', price_minor: '4900', proposed_by: finance1, state: 'active' },
    ]);
    const m = await db.query<{ member_party_id: string; funder_party_id: string; status: string }>(`select member_party_id, funder_party_id, status from billing.membership`);
    expect(m.rows).toEqual([{ member_party_id: byKey(personas, 'dana').partyId, funder_party_id: byKey(personas, 'ben').partyId, status: 'active' }]);

    const again = await seed(target);
    expect(again.funding).toEqual(funding);
    expect(await count('billing.plan_version')).toBe(2);
    expect(await count('billing.membership')).toBe(1);
    expect(await count("ops.approval_request where kind = 'plan_version'")).toBe(2);
    expect(formatTable(again)).toContain("Funding: ben pays dana's demo-club-us v1 membership (active)");
  }, 120_000);

  it('every seeded admin action is attributed to the staff id of the persona that did it, and two-person steps name two different staff ids (T-1489 c)', async () => {
    const { staff, institution } = await seed(target);
    const id = (sub: string): string => staff![sub]!;
    const party = (sub: string): string => id(sub);
    const subs = Object.keys(staff!);
    expect(subs.sort()).toEqual(['staff-admin-1', 'staff-admin-2', 'staff-compliance-1', 'staff-compliance-2', 'staff-finance-1', 'staff-finance-2', 'staff-support-1']);
    // The institution: created by the first admin.
    const created = await db.query<{ created_by: string }>('select created_by from org.institution_onboarding');
    expect(created.rows).toEqual([{ created_by: party('staff-admin-1') }]);
    // Each two-person step: the proposer and the approver are two different staff ids, and they are the persona the seed named.
    const decided = await db.query<{ kind: string; requested_by: string; approvers: string[] }>(
      `select r.kind, r.requested_by, array_agg(d.decided_by order by d.at, d.id) as approvers from ops.approval_request r join ops.approval_decision d on d.request_id = r.id
        where r.kind in ('staff_grant', 'price_rule', 'plan_version') group by r.id, r.kind, r.requested_by`,
    );
    const expected: Record<string, [string, string]> = { staff_grant: ['staff-admin-1', 'staff-admin-2'], price_rule: ['staff-finance-1', 'staff-finance-2'], plan_version: ['staff-finance-1', 'staff-finance-2'] };
    expect(decided.rows).toHaveLength(2 + 1 + 2);
    for (const r of decided.rows) {
      const [proposer, approver] = expected[r.kind]!;
      expect(r.requested_by).toBe(party(proposer!));
      expect(r.approvers).toEqual([party(proposer!), party(approver!)]);
      expect(new Set(r.approvers).size).toBe(2);
    }
    const rule = await db.query<{ proposed_by: string }>('select proposed_by from addons.price_rule');
    expect(rule.rows).toEqual([{ proposed_by: id('staff-finance-1') }]);
    // The audit trail names staff by their derived party id, never by a persona label or a seed placeholder.
    const actors = await db.query<{ actor_id: string; action: string }>(`select distinct actor_id, action from audit.entry where actor_role in ('admin', 'compliance', 'finance')`);
    const known = new Set(subs.map(party));
    expect(actors.rows.length).toBeGreaterThan(0);
    for (const a of actors.rows) expect(known.has(a.actor_id)).toBe(true);
    expect(actors.rows.find((a) => a.action === 'institution.create')!.actor_id).toBe(party('staff-admin-1'));
    expect(await count(`ops.approval_request where kind in ('staff_grant', 'price_rule', 'plan_version', 'zuz_staff_change') and requested_by not in (${[...known].map((k) => `'${k}'`).join(', ')})`)).toBe(0);
    expect(institution!.id).toBeTruthy();
  }, 120_000);

  it('without a staff key the seed says how to get one and makes no institution', async () => {
    const { staffKey: _none, ...plain } = target;
    const result = await seed(plain);
    expect(result.institution).toBeUndefined();
    expect(formatTable(result)).toContain('ADMIN_API_SIGNING_KEY');
  }, 60_000);
});

describe('seedRecipientProfile (T-1666)', () => {
  type Fake = Parameters<typeof seedRecipientProfile>[0];
  const refusal = (status: number, code: string) => new ApiError(status, { type: 'about:blank', title: code, status, code } as unknown as ConstructorParameters<typeof ApiError>[1]);

  it('sets the category when none is stored, and writes nothing when one is', async () => {
    const calls: string[] = [];
    const unset = { get: async () => ({ category: null }), patch: async (_p: string, o: { body: { category: string } }) => void calls.push(`patch ${o.body.category}`) } as unknown as Fake;
    await seedRecipientProfile(unset);
    expect(calls).toEqual(['patch other']);
    const set = { get: async () => ({ category: 'rabbi' }), patch: async () => void calls.push('patch again') } as unknown as Fake;
    await seedRecipientProfile(set);
    expect(calls).toEqual(['patch other']);
  });

  it('leaves the step alone when the flag is off (FEATURE_OFF), and throws any other failure', async () => {
    const off = { get: async () => { throw refusal(404, 'FEATURE_OFF'); }, patch: async () => { throw new Error('must not patch'); } } as unknown as Fake;
    await expect(seedRecipientProfile(off)).resolves.toBeUndefined();
    const down = { get: async () => { throw refusal(503, 'PROVIDER_UNAVAILABLE'); }, patch: async () => undefined } as unknown as Fake;
    await expect(seedRecipientProfile(down)).rejects.toThrow();
    const offOnPatch = { get: async () => ({ category: null }), patch: async () => { throw refusal(404, 'FEATURE_OFF'); } } as unknown as Fake;
    await expect(seedRecipientProfile(offOnPatch)).resolves.toBeUndefined();
  });
});
