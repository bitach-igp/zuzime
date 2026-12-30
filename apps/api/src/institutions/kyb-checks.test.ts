// T-0622 automated KYB checks (TST-INS-011, checks rows), over HTTP against the KybPort simulator:
// - with `institutions.kyb.checks` off, a run answers FEATURE_OFF and records nothing;
// - a clean amuta and its T2 chair come back clear on every check, with the provider and its references, and
//   the record then supports an approval;
// - a sanctioned board member is a hit that blocks until disposed of;
// - another registered name, a struck-off entry and a US school missing from IRS data are each recorded;
// - an outage records nothing at all, and a malformed identifier is refused.
// T-2115 (REQ-INS-013): a run screens every name the record holds, and writes all its rows or none.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { uuidv7 } from '@zuz/domain';
import { KybSimulator, type KybPort } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor } from '../test-staff.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { decideKyb } from '../test-institution.ts';
import { KybChecks } from './kyb-checks.ts';
import type { KybRecord } from './kyb.ts';

let db: TestDatabase;
let app: App;
let off: App;
let privateKey: CryptoKey;
const NOW = new Date('2026-11-10T09:00:00Z');
const CLEO = { sub: 'compliance-cleo', roles: ['compliance'] };

const token = (who: { sub: string; roles: string[] }) =>
  staffFor(db, who.sub, who.roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (a: App, method: string, url: string, body?: unknown, key?: string) =>
  dispatch(a, { method, url, headers: { authorization: `Bearer ${await token(CLEO)}`, ...(key ? { 'idempotency-key': key } : {}) }, rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const runChecks = (inst: string, identifier: string, legalName = 'Yeshivat Example', a: App = app) => call(a, 'POST', `/v1/admin/institutions/${inst}/kyb/run`, { identifier, legalName });
const checkCount = async (inst: string) => Number((await db.query<{ n: number }>('select count(*)::int as n from org.kyb_check where institution_id = $1', [inst])).rows[0]!.n);

async function institution(market: 'IL' | 'US' = 'IL'): Promise<string> {
  const id = uuidv7();
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', $2)`, [id, market]);
  return id;
}
async function person(inst: string, fullName: string, tier: 'T1' | 'T2' = 'T2'): Promise<string> {
  const party = uuidv7();
  await db.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, $3, 'active', $4)`, [party, randomBytes(32), randomBytes(16), NOW]);
  await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, $3, 'IL', 'simulator', 'approved', $4, $4::timestamptz + interval '1 day', $4)`, [`kyc-${party}`, party, tier, NOW]);
  return ((await call(app, 'POST', `/v1/admin/institutions/${inst}/kyb/people`, { fullName, roles: ['board', 'control'], partyId: party }, `p-${inst}-${fullName}`)).body as { id: string }).id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  const opts = { db, registry: new SimulatorHost().registry, market: 'IL' as const, signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW };
  app = createApp({ ...opts, flags: new StaticFlags(undefined, { 'institutions.kyb.checks': true }) });
  off = createApp({ ...opts, identity: app.services.identity, flags: new StaticFlags() });
}, 60_000);
afterAll(async () => db.close());

describe('automated KYB checks (T-0622, TST-INS-011)', () => {
  it('off, a run answers FEATURE_OFF and records nothing', async () => {
    const inst = await institution();
    expect((await runChecks(inst, '580123456', 'Yeshivat Example', off)).body).toMatchObject({ code: 'FEATURE_OFF' });
    expect(await checkCount(inst)).toBe(0);
  });

  it('a clean amuta and its T2 chair come back clear on every check, with the provider and its references; the record then supports an approval', async () => {
    const inst = await institution();
    const chair = await person(inst, 'Rav Chair Example');
    const r = await runChecks(inst, '580123456');
    expect(r.status).toBe(200);
    const record = r.body as KybRecord;
    expect(record.checks.map((c) => [c.kind, c.personId ?? 'institution', c.result, c.provider])).toEqual([
      ['exempt_status', 'institution', 'clear', 'simulator'],
      ['identifier', 'institution', 'clear', 'simulator'],
      ['pep', 'institution', 'clear', 'simulator'],
      ['pep', chair, 'clear', 'simulator'],
      ['registry', 'institution', 'clear', 'simulator'],
      ['sanctions', 'institution', 'clear', 'simulator'],
      ['sanctions', chair, 'clear', 'simulator'],
    ]);
    expect(record.checks.find((c) => c.kind === 'identifier')).toMatchObject({ evidenceRef: 'sim-registry:IL:580123456', detail: { identifier: '580123456', registeredName: 'Yeshivat Example' } });
    expect(record.checks.find((c) => c.kind === 'exempt_status')!.detail).toEqual({ status: 'shown', properManagementYear: 2026 });
    expect(record.checks.find((c) => c.kind === 'registry')!.detail).toMatchObject({ status: 'active', entityType: 'amuta' });
    expect(record.blocking).toEqual([]);
  });

  it('a sanctioned board member is a hit that blocks until disposed of', async () => {
    const inst = await institution();
    await person(inst, 'Rav Chair Example');
    const bad = await person(inst, 'Sanctioned Person Example');
    const record = (await runChecks(inst, '580123456')).body as KybRecord;
    const hit = record.checks.find((c) => c.kind === 'sanctions' && c.personId === bad)!;
    expect(hit).toMatchObject({ result: 'hit', evidenceRef: expect.stringContaining('sdn'), detail: { matches: [{ list: 'OFAC SDN', score: 0.92 }] } });
    expect(record.blocking).toEqual([`sanctions_hit_undisposed:${hit.id}`]);
  });

  it('another registered name, a struck-off entry and a US school missing from IRS data are each recorded as what they are', async () => {
    const other = (await runChecks(await institution(), '580123111')).body as KybRecord;
    expect(other.checks.find((c) => c.kind === 'identifier')).toMatchObject({ result: 'hit', detail: { registeredName: 'Another Registered Name', legalName: 'Yeshivat Example' } });
    expect(other.blocking).toContain('identifier_not_clear');
    const struck = (await runChecks(await institution(), '580123000')).body as KybRecord;
    expect(struck.checks.find((c) => c.kind === 'registry')).toMatchObject({ result: 'hit', detail: { status: 'struck_off' } });
    const church = (await runChecks(await institution('US'), '12-3456222', 'Day School Example')).body as KybRecord;
    expect(church.checks.find((c) => c.kind === 'exempt_status')).toMatchObject({ result: 'missing', detail: { status: 'not_found', possibleChurch: true } });
    expect(church.blocking).toContain('exempt_status_not_shown');
  });

  it('an outage records nothing at all; a malformed identifier or a missing name is refused; support cannot run checks', async () => {
    const inst = await institution();
    await person(inst, 'Rav Chair Example');
    expect((await runChecks(inst, '580123999')).body).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await checkCount(inst)).toBe(0);
    expect((await runChecks(inst, '12345')).status).toBe(422);
    expect((await runChecks(inst, '580123456', ' ')).status).toBe(422);
    const support = await dispatch(app, { method: 'POST', url: `/v1/admin/institutions/${inst}/kyb/run`, headers: { authorization: `Bearer ${await token({ sub: 'sam', roles: ['support'] })}` }, rawBody: JSON.stringify({ identifier: '580123456', legalName: 'X' }), now: NOW });
    expect(support.status).toBe(403);
    expect(await checkCount(inst)).toBe(0);
  });
});

describe('a run screens every name the record holds (T-2115, TST-INS-011, TST-INS-013)', () => {
  /** The names the screening list holds today, and every list of names asked about. */
  const listed = new Set<string>();
  const asked: string[][] = [];
  const sim = new KybSimulator();
  /** Runs once, while the provider is being asked. */
  let meanwhile: (() => Promise<unknown>) | undefined;
  /** Names the provider answers with the sanctions matches given. */
  const flooded = new Map<string, string[]>();
  const port: KybPort = {
    lookupEntity: (i) => sim.lookupEntity(i),
    exemptStatus: (i) => sim.exemptStatus(i),
    screen: async ({ names }) => {
      asked.push([...names]);
      const step = meanwhile;
      meanwhile = undefined;
      await step?.();
      const answers = await sim.screen({ names: names.map((n) => (listed.has(n) ? `Sanctioned ${n}` : n)) });
      return answers.map((a, i) => ({ ...a, matches: flooded.get(names[i]!)?.map((reference) => ({ kind: 'sanctions' as const, list: 'OFAC SDN', score: 0.9, reference })) ?? a.matches }));
    },
  };
  const run = (inst: string, legalName: string) =>
    new KybChecks({ db, kyb: app.services.institutionKyb, flags: app.services.flags, port: () => port, provider: () => 'simulator' }).run(inst, { identifier: '580123456', legalName }, CLEO_PARTY, NOW);
  const CLEO_PARTY = uuidv7(NOW);
  const own = (record: KybRecord, kind: 'sanctions' | 'pep') => record.checks.find((c) => c.kind === kind && !c.personId)!;
  const application = (inst: string, legalName: string) =>
    db.query(`insert into org.institution_application (id, institution_id, applicant_party_id, idempotency_key, legal_name, registration_number, address, created_at) values ($1, $2, $3, $4, $5, '580123456', '{}', $6)`, [uuidv7(), inst, uuidv7(), `t2115-${inst}`, legalName, NOW]);

  it('the institution\'s name, its application\'s legal name, each earlier run\'s and the typed one, each once', async () => {
    const inst = await institution();
    await application(inst, '  Applied Name Example ');
    const chair = await person(inst, 'Rav Chair Example');
    asked.length = 0;
    await run(inst, 'First Name Example');
    await run(inst, '  yeshivat example ');
    await run(inst, 'APPLIED NAME EXAMPLE');
    await run(inst, 'Second Name Example');
    expect(asked[0]).toEqual(['Yeshivat Example', 'Applied Name Example', 'First Name Example', 'Rav Chair Example']);
    expect(asked[1]).toEqual(asked[0]);
    expect(asked[2]).toEqual(asked[0]);
    expect(asked[3]).toEqual(['Yeshivat Example', 'Applied Name Example', 'First Name Example', 'Second Name Example', 'Rav Chair Example']);
    // The answers after the names are the people's own.
    listed.add('Rav Chair Example');
    const record = await run(inst, 'Second Name Example');
    listed.clear();
    expect(own(record, 'sanctions').result).toBe('clear');
    expect(record.checks.find((c) => c.kind === 'sanctions' && c.personId === chair)!.result).toBe('hit');
  });

  it('a true match under one name still counts after a run under another, and is lifted once every name is clear', async () => {
    const inst = await institution();
    await decideKyb(db, inst, 'approved');
    const kyb = app.services.institutionKyb;
    const payouts = () => app.services.kybGate.allows(inst, 'payouts');
    listed.add('Old Name Example');
    const hit = own(await run(inst, 'Old Name Example'), 'sanctions');
    expect(hit.result).toBe('hit');
    await kyb.dispose(hit.id, { outcome: 'true_match', note: 'Confirmed' }, { partyId: CLEO_PARTY, role: 'compliance' }, NOW);
    const under = own(await run(inst, 'New Name Example'), 'sanctions');
    expect(under).toMatchObject({ result: 'hit', detail: { matches: [{ list: 'OFAC SDN' }] } });
    expect(await kyb.openSanctionsMatches(inst)).toContain(hit.id);
    expect(await payouts()).toBe(false);

    // A second name is listed too: the check holds the matches of both.
    listed.add('New Name Example');
    const both = own(await run(inst, 'New Name Example'), 'sanctions');
    expect(both.detail['matches']).toHaveLength(2);
    expect(both.evidenceRef!.split(' ')).toHaveLength(2);
    for (const id of [under.id, both.id]) await kyb.dispose(id, { outcome: 'true_match', note: 'Confirmed' }, { partyId: CLEO_PARTY, role: 'compliance' }, NOW);

    listed.clear();
    expect(own(await run(inst, 'New Name Example'), 'sanctions').result).toBe('clear');
    expect(await kyb.openSanctionsMatches(inst)).toEqual([]);
    expect(await payouts()).toBe(true);
  });

  it('a PEP match under an earlier name is a hit of the institution too', async () => {
    const inst = await institution();
    await run(inst, 'Exposed Name Example');
    expect(own(await run(inst, 'Plain Name Example'), 'pep').result).toBe('hit');
  });

  it('a run that has not screened a name the record holds when it comes to write is refused and writes nothing', async () => {
    const inst = await institution();
    listed.add('Other Name Example');
    let written = 0;
    meanwhile = async () => {
      await run(inst, 'Other Name Example');
      written = await checkCount(inst);
    };
    await expect(run(inst, 'Plain Name Example')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(written).toBeGreaterThan(0);
    expect(await checkCount(inst)).toBe(written);
    expect(own(await app.services.institutionKyb.record(inst), 'sanctions').result).toBe('hit');
    // Run again, it screens that name too.
    expect(own(await run(inst, 'Plain Name Example'), 'sanctions').result).toBe('hit');
    expect(asked.at(-1)).toContain('Other Name Example');
    listed.clear();
  });

  it('references beyond what evidence_ref holds are cut at a whole reference, and the detail keeps every match', async () => {
    const references = Array.from({ length: 60 }, (_, i) => `list-entry-${String(i).padStart(2, '0')}-${'x'.repeat(20)}`);
    flooded.set('Yeshivat Example', references);
    const check = own(await run(await institution(), 'Yeshivat Example'), 'sanctions');
    expect((check.detail['matches'] as { reference: string }[]).map((m) => m.reference)).toEqual(references);
    expect(check.evidenceRef!.length).toBeLessThanOrEqual(500);
    expect(check.evidenceRef!.length).toBeGreaterThan(450);
    expect(check.evidenceRef!.split(' ')).toEqual(references.slice(0, check.evidenceRef!.split(' ').length));

    flooded.set('Yeshivat Example', ['y'.repeat(600)]);
    const long = own(await run(await institution(), 'Yeshivat Example'), 'sanctions');
    expect(long.evidenceRef).toBe('y'.repeat(500));
    expect(long.detail['matches']).toMatchObject([{ reference: 'y'.repeat(600) }]);
    flooded.clear();
  });

  it.each([
    ['registry', false], ['identifier', false], ['exempt_status', false], ['sanctions', false], ['pep', false], ['sanctions', true], ['pep', true],
  ] as const)('a failure writing the %s row (on a person: %s) leaves none of the run', async (kind, onPerson) => {
    const inst = await institution();
    await person(inst, 'Rav Chair Example');
    await db.query(`create or replace function public.t2115_fail() returns trigger language plpgsql as $$ begin raise exception 't2115 injected'; end $$`);
    await db.query(`create trigger t2115_fail before insert on org.kyb_check for each row when (new.kind = '${kind}' and new.person_id is ${onPerson ? 'not null' : 'null'}) execute function public.t2115_fail()`);
    try {
      await expect(run(inst, 'Yeshivat Example')).rejects.toThrow('t2115 injected');
    } finally {
      await db.query('drop trigger t2115_fail on org.kyb_check');
    }
    expect(await checkCount(inst)).toBe(0);
  });
});
