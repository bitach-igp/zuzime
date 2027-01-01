// Demo seed (T-0032): makes the personas in personas.ts on a running demo stack (T-0031) through its API
// and its simulator panel only, never by writing tables. Each persona signs up with the simulator's OTP and
// a seeded passkey, has KYC decided through the panel's `kyc/decide` hook (the decision then reaches the
// API as the vendor's webhook), and is funded with card loads. Every call that takes an idempotency key
// gets one derived from the persona, and a persona that already exists is signed in instead of made
// again, so a second run creates nothing and prints the same table. T-1666: each persona also states its recipient
// profile (the member app's step after sign-up), so a sign-in lands on Home.
//
// With a staff signing key (ADMIN_API_SIGNING_KEY, the console's key from .env.local-staff) it first makes the demo's Zuz staff real
// staff accounts (staff.ts, T-1489: the two admins through founding codes, the others as development-only seeded accounts, each with a
// simulator passkey), signs them in through /admin/auth/sign-in, and then onboards
// the demo yeshiva through /admin/* as two staff admins, grants its finance personas (one admin proposes,
// the other approves), and imports its roster as the first finance persona (T-0034). T-0933: two finance staff
// propose and approve a demo plan per market, and Ben then funds Dana's membership on the US one.
// T-2337: on a US stack it then makes the non-profit (NONPROFIT) the same way: its staff and KYB, its roster, a US account of
// its own entity that the simulated bank approves and the panel funds, and one beneficiary's per-diem account.
//
//   pnpm --filter @zuz/demo seed     (DEMO_API_URL and DEMO_PANEL_URL default to the dev ports, MARKET to US)
import { pathToFileURL } from 'node:url';
import type { JWK } from 'jose';
import { createPiiCipher, type PiiCipher } from '@zuz/api/crypto/pii';
import type { Database } from '@zuz/api/db';
import { createPgDatabase, type PgDatabase } from '@zuz/api/pg';
import { loadConfig, Secret, toDecimal } from '@zuz/domain';
import { SIM_OTP_CODE, type PasskeyAuthenticationOptions, type PasskeyRegistrationOptions } from '@zuz/ports';
import { ApiError, createClient, type Schemas } from '@zuz/sdk';
import { z } from 'zod';
import { DEFAULT_PORT, DEFAULT_SIMULATOR_PORT } from './dev.ts';
import { DEMO_PLANS, DEMO_PRICE_RULE, deviceIdOf, FUNDING, INSTITUTION, MISSING, NONPROFIT, passkeyOf, PERSONAS, rosterCsv, STAFF_PERSONAS, type Persona } from './personas.ts';
import { assertLoopback, assertLoopbackDatabase, seedStaff, staffClients } from './staff.ts';

export interface SeedTarget {
  /** The API's base URL, with or without /v1. */
  apiUrl: string;
  /** The simulator control panel's base URL. */
  panelUrl: string;
  /** The running stack's market. `US`, with the staff key, adds the non-profit (T-2337). */
  market?: 'US' | 'IL' | undefined;
  /** The console's private staff-token key and its kid; without it the yeshiva is not seeded. */
  staffKey?: { jwk: JWK; kid: string } | undefined;
  /**
   * What the staff seed needs (T-1489): the API's database and PII cipher (the demo's staff accounts are real, so the founding codes and the
   * demo approvals are rows) and this process's `APP_ENV`, which must be development or test. Required with `staffKey`.
   */
  staff?: { db: Database; pii: PiiCipher; appEnv: string | undefined } | undefined;
}

export interface SeededInstitution {
  id: string;
  name: string;
  /** Persona keys of its active finance staff. */
  finance: string[];
  rosterStatus: string;
  rosterRows: number;
  /** Each student persona and where their roster row stands after they accept its invite (T-0626). */
  students: { key: string; status: string }[];
}

export interface SeededNonprofit {
  id: string;
  name: string;
  /** Persona keys of its active admin and finance staff. */
  admin: string[];
  finance: string[];
  /** The home account's balance in US cents; absent when the simulated bank no longer holds it (the stack restarted). */
  home?: bigint | undefined;
  /** Each beneficiary's roster status, and its per-diem account and card as the API records them. */
  beneficiaries: { key: string; status: string; account: string; card: string }[];
}

export interface SeedResult {
  personas: SeededPersona[];
  institution?: SeededInstitution | undefined;
  nonprofit?: SeededNonprofit | undefined;
  /** The staff id of each seeded Zuz staff persona, by persona key (T-1489); needs the staff key. */
  staff?: Record<string, string> | undefined;
  /** The demo's eSIM price rule and the plans the catalogue sync priced with it (T-0929); needs the staff key. */
  catalogue?: { rule: string; esimPlans: number } | undefined;
  /** The demo plans as finance left them (T-0933); needs the staff key. */
  plans?: { planCode: string; version: number; state: string }[] | undefined;
  /** Ben's membership for Dana on the US demo plan (REC-01, REC-04). */
  funding?: { funder: string; member: string; planCode: string; planVersion: number; status: string } | undefined;
}

export interface SeededPersona {
  persona: Persona;
  partyId: string;
  kyc: 'none' | 'T1' | 'T2';
  usd: bigint;
  ils: bigint;
  /** Status of the persona's newest card, or 'none'. */
  card: string;
}

type Client = ReturnType<typeof createClient>;
type StaffClients = ReturnType<typeof staffClients>;

/** The contract types the WebAuthn payloads as empty objects; the server reads the simulator's fields. */
const wire = (response: object): Record<string, never> => response as Record<string, never>;

/** The access token's subject is the party id; the seed only reads it, the API verifies it. */
const partyOf = (accessToken: string): string => (JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub: string }).sub;

export async function seed(target: SeedTarget): Promise<SeedResult> {
  if (target.staffKey) assertLoopback(target.apiUrl, 'the API the seed talks to'); // before the first write of any kind
  const personas: SeededPersona[] = [];
  for (const persona of PERSONAS.filter((p) => !p.nonprofit)) personas.push(await seedPersona(target, persona));
  if (!target.staffKey) return { personas };
  if (!target.staff) throw new Error('The staff key is set but not the staff handle (the database, the PII cipher and APP_ENV): the demo staff are real accounts');
  const staff = await seedStaff(target.staff, target, target.staffKey, STAFF_PERSONAS, new Date());
  const clients = staffClients(target, target.staffKey);
  const institution = await seedInstitution(target, clients, personas);
  const catalogue = await seedCatalogue(target, clients);
  const plans = await seedPlans(target, clients);
  const result: SeedResult = { personas, staff, institution, catalogue, plans, funding: await seedFunding(target, personas) };
  if (target.market !== NONPROFIT.market) return result;
  const people: SeededPersona[] = [];
  for (const persona of PERSONAS.filter((p) => p.nonprofit)) people.push(await seedPersona(target, persona));
  return { ...result, personas: [...personas, ...people], nonprofit: await seedNonprofit(target, clients, people) };
}

/**
 * The demo plans (T-0933) the way Zuz finance makes a plan version (T-0932): proposed by one finance member through
 * the admin API and approved by another, so a member can join on it. A rerun finds each version active and proposes
 * nothing; a version someone rejected is passed over and proposed again.
 */
async function seedPlans(target: SeedTarget, staff: StaffClients): Promise<{ planCode: string; version: number; state: string }[]> {
  const [proposer, approver] = await Promise.all([staff.client(DEMO_PRICE_RULE.proposer), staff.client(DEMO_PRICE_RULE.approver)]);
  const { items } = await proposer.get('/admin/plans');
  const out: { planCode: string; version: number; state: string }[] = [];
  for (const plan of DEMO_PLANS) {
    let v = items.filter((i) => i.planCode === plan.planCode && i.state !== 'rejected').sort((a, b) => b.version - a.version)[0];
    v ??= await proposer.post('/admin/plans', { body: { ...plan, price: { ...plan.price }, entitlements: { ...plan.entitlements } } });
    if (v.state === 'proposed') v = await approver.post('/admin/plans/{code}/versions/{version}/approve', { path: { code: plan.planCode, version: v.version } });
    if (v.state !== 'active') throw new Error(`The demo plan ${plan.planCode} is ${v.state} after a second finance approval`);
    out.push({ planCode: v.planCode, version: v.version, state: v.state });
  }
  return out;
}

/**
 * Ben, signed in, invites Dana to the US demo plan; Dana follows the link from the panel's notify outbox, signed in, and accepts, which
 * starts the membership Ben pays for (T-0307). A membership is only started for oneself or for a member who accepted the funder's invite
 * (T-0312), so the seed goes the way the apps do. The keys make a rerun the same invite and the same acceptance.
 */
async function seedFunding(target: SeedTarget, personas: readonly SeededPersona[]): Promise<NonNullable<SeedResult['funding']>> {
  const funder = personas.find((p) => p.persona.key === FUNDING.funder);
  const member = personas.find((p) => p.persona.key === FUNDING.member);
  if (!funder || !member) throw new Error(`No ${FUNDING.funder} or ${FUNDING.member} persona to link`);
  const funderTokens = await signIn(target, funder.persona);
  if (!funderTokens) throw new Error(`${FUNDING.funder} cannot sign in to fund ${FUNDING.member}`);
  const ben = memberClient(target, funder.persona, funderTokens.accessToken);
  // A membership made by an earlier run is the answer: a restarted stack's billing vendor and outbox no longer know how it was made.
  const held = (await ben.get('/memberships')).items.find((m) => m.memberPartyId === member.partyId && m.status !== 'cancelled');
  if (held) return { funder: FUNDING.funder, member: FUNDING.member, planCode: held.planCode, planVersion: held.planVersion ?? 0, status: held.status };
  // Saving a card is what makes Ben a customer of the billing vendor, which inviting needs (T-0306); opening the sheet is idempotent.
  await ben.post('/me/billing/setup-sheet', {});
  await ben.post('/funder-invites', { body: { memberName: member.persona.name, phone: member.persona.phone, planCode: FUNDING.planCode }, idempotencyKey: `seed-${FUNDING.funder}-invites-${FUNDING.member}` });
  const token = await inviteToken(target, member.persona.phone, ['funder.invite']);
  // The outbox lives in the dev process's memory: after a restart the link is gone.
  if (!token) throw new Error(`The invite link for ${FUNDING.member} is not in the panel outbox (sent before a restart) and no membership exists yet`);
  const memberTokens = await signIn(target, member.persona);
  if (!memberTokens) throw new Error(`${FUNDING.member} cannot sign in to accept ${FUNDING.funder}'s invite`);
  const { membership: m } = await memberClient(target, member.persona, memberTokens.accessToken).post('/funder-invites/{token}/accept', { path: { token }, idempotencyKey: `seed-${FUNDING.funder}-funds-${FUNDING.member}` });
  return { funder: FUNDING.funder, member: FUNDING.member, planCode: m.planCode, planVersion: m.planVersion ?? 0, status: m.status };
}

/**
 * The demo's eSIM price rule (T-0929), the way Zuz finance sets one: proposed by one finance member through the
 * admin API, approved by another. A rerun finds the active rule and proposes nothing. Then the nightly catalogue
 * sync runs now from the panel, so the club lists the plans at the rule's prices.
 */
async function seedCatalogue(target: SeedTarget, staff: StaffClients): Promise<{ rule: string; esimPlans: number }> {
  const { proposer: proposerSub, approver: approverSub, ...rule } = DEMO_PRICE_RULE;
  const [proposer, approver] = await Promise.all([staff.client(proposerSub), staff.client(approverSub)]);
  const same = (r: Schemas['PriceRule']) => r.kind === rule.kind && r.provider === rule.provider && r.skuPattern === rule.skuPattern && r.marginBps === rule.marginBps;
  const { items } = await proposer.get('/admin/price-rules');
  let current = items.find((r) => same(r) && r.state !== 'rejected');
  if (!current) current = await proposer.post('/admin/price-rules', { body: { ...rule, floor: { ...rule.floor } } });
  if (current.state === 'proposed') current = await approver.post('/admin/price-rules/{id}/approve', { path: { id: current.id } });
  const synced = (await panelJob(target, 'catalogue-sync')) as { esim?: { priced: number } } | undefined;
  return { rule: current.state, esimPlans: synced?.esim?.priced ?? 0 };
}

async function panelJob(target: SeedTarget, name: string): Promise<unknown> {
  const res = await fetch(`${target.panelUrl.replace(/\/$/, '')}/jobs/${name}/run`, { method: 'POST' });
  const body = (await res.json()) as { ok?: boolean; result?: unknown; error?: string };
  if (!body.ok) throw new Error(`Panel job ${name} failed: ${body.error ?? res.status}`);
  return body.result;
}

/**
 * The yeshiva through the admin API: created once (keyed), each finance persona proposed by the first admin
 * and approved by the second, then the roster imported by the first finance persona, signed in again so
 * its token carries org_finance. A rerun finds the institution, the active staff and the keyed import.
 */
async function seedInstitution(target: SeedTarget, staff: StaffClients, personas: readonly SeededPersona[]): Promise<SeededInstitution> {
  const [proposer, approver] = await Promise.all(INSTITUTION.admins.map((sub) => staff.client(sub)));
  const yeshiva = await proposer!.post('/admin/institutions', { body: { name: INSTITUTION.name, market: INSTITUTION.market, reason: 'Demo seed: the pilot yeshiva' }, idempotencyKey: `seed-${INSTITUTION.key}-create` });
  const finance = personas.filter((r) => r.persona.staff === 'finance');
  for (const f of finance) await grantStaff(proposer!, approver!, yeshiva.id, INSTITUTION.key, f, 'finance');
  await seedKyb(target, staff, yeshiva.id, INSTITUTION, personas);
  const importer = finance[0];
  if (!importer) throw new Error('No finance persona to import the roster');
  const roster = await importRoster(await signedIn(target, importer.persona), yeshiva.id, rosterCsv(), `seed-${INSTITUTION.key}-roster-2`);
  const students = await seedStudents(target, personas);
  const active = await activeStaff(proposer!, yeshiva.id, 'finance');
  return { id: yeshiva.id, name: yeshiva.name, finance: finance.filter((f) => active.has(f.partyId)).map((f) => f.persona.key), rosterStatus: roster.status, rosterRows: roster.rowCount, students };
}

/** The party ids of an institution's active staff in one role. */
async function activeStaff(admin: Client, institutionId: string, role: 'admin' | 'finance'): Promise<Set<string>> {
  const { items } = await admin.get('/admin/institutions/{id}/staff', { path: { id: institutionId } });
  return new Set(items.filter((s) => s.active && s.role === role).map((s) => s.partyId));
}

/** One institution staff grant: proposed by a Zuz admin and approved by a second. A rerun finds the active staff and proposes nothing. */
async function grantStaff(proposer: Client, approver: Client, institutionId: string, orgKey: string, who: SeededPersona, role: 'admin' | 'finance'): Promise<void> {
  if ((await activeStaff(proposer, institutionId, role)).has(who.partyId)) return;
  const { grant } = await proposer.post('/admin/institutions/{id}/staff', { path: { id: institutionId }, body: { partyId: who.partyId, role, reason: `Demo seed: ${who.persona.role}` }, idempotencyKey: `seed-${orgKey}-${role}-${who.persona.key}` });
  if (!grant) throw new Error(`The ${role} grant for ${who.persona.key} opened no approval`);
  const done = await approver.post('/admin/staff-grants/{id}/approve', { path: { id: grant.id } });
  if (done.staff?.role !== role) throw new Error(`The ${role} grant for ${who.persona.key} is ${done.grant?.status ?? 'missing'} after the second approval`);
}

/** The committed roster import, by institution staff; the same key answers the first import. */
async function importRoster(importer: Client, institutionId: string, csv: string, key: string): Promise<{ status: string; rowCount: number }> {
  const roster = await importer.post('/institutions/{id}/rosters', { path: { id: institutionId }, body: { csv, mapping: { ...INSTITUTION.roster.mapping }, commit: true }, idempotencyKey: key });
  if (roster.status !== 'committed') throw new Error(`The roster import is ${roster.status}: ${JSON.stringify(roster.errors)}`);
  return roster;
}

/** The token of the invite link the panel's outbox holds for an address; undefined when it was sent before a restart. */
async function inviteToken(target: SeedTarget, to: string, templates: readonly string[]): Promise<string | undefined> {
  const outbox = (await panelHook(target, 'notify', 'outbox', { to })) as { template: string; data: Record<string, string> }[];
  const link = outbox.find((m) => templates.includes(m.template))?.data['inviteUrl'];
  return (link ? new URL(link).searchParams.get('token') : undefined) ?? undefined;
}

const ROSTER_INVITES = ['institution.invite', 'institution.invite_reminder'] as const;

/**
 * Each student persona follows the invite their roster row sent (T-0626), as they would from their inbox: the
 * panel's notify outbox has the link, and they accept it signed in. A rerun replays the same accept and gets
 * the same answer. The outbox lives in the dev process's memory, so after a restart a link sent before it is
 * gone; the table says so rather than guessing.
 */
async function seedStudents(target: SeedTarget, personas: readonly SeededPersona[]): Promise<{ key: string; status: string }[]> {
  const out: { key: string; status: string }[] = [];
  for (const row of INSTITUTION.roster.students) {
    const student = personas.find((p) => p.persona.key === row.persona);
    if (!student) throw new Error(`No persona ${row.persona} for the roster`);
    const token = await inviteToken(target, row.funderEmail, ROSTER_INVITES);
    if (!token) {
      out.push({ key: row.persona, status: 'link not in the panel outbox (sent before a restart)' });
      continue;
    }
    const joined = await (await signedIn(target, student.persona)).post('/invites/{token}/accept', { path: { token }, idempotencyKey: `seed-${INSTITUTION.key}-join-${row.persona}` });
    out.push({ key: row.persona, status: joined.status });
  }
  return out;
}

/**
 * The US non-profit (T-2337), through the API and the panel only: its admin and two finance staff, its KYB with a T2 control
 * person, a roster of two beneficiaries who accept their invites (verified: no wallet KYC) and state the details an open needs,
 * its own entity's US account, and one beneficiary's per-diem account with its card. A rerun reads each step as done. No
 * allowance is made or run. A stack restarted on the old database has lost the simulated bank, and nothing is opened on it.
 */
async function seedNonprofit(target: SeedTarget, staff: StaffClients, people: readonly SeededPersona[]): Promise<SeededNonprofit> {
  const [proposer, approver] = await Promise.all(NONPROFIT.admins.map((sub) => staff.client(sub)));
  const org = await proposer!.post('/admin/institutions', { body: { name: NONPROFIT.name, market: NONPROFIT.market, reason: 'Demo seed: a US non-profit that funds per-diem accounts' }, idempotencyKey: `seed-${NONPROFIT.key}-create` });
  const path = { id: org.id };
  const person = (key: string): SeededPersona => people.find((p) => p.persona.key === key)!;
  for (const key of [NONPROFIT.admin, ...NONPROFIT.finance]) await grantStaff(proposer!, approver!, org.id, NONPROFIT.key, person(key), person(key).persona.staff!);
  await seedKyb(target, staff, org.id, NONPROFIT, people);

  // Signed in after the grants, so each token carries the new role.
  const admin = await signedIn(target, person(NONPROFIT.admin).persona, { 'x-forwarded-for': REQUESTER_ADDRESS });
  const finance = await signedIn(target, person(NONPROFIT.finance[0]).persona);
  await importRoster(finance, org.id, rosterCsv(NONPROFIT.roster.students), `seed-${NONPROFIT.key}-roster`);
  const rosterRow = async (key: string): Promise<Schemas['RosterMember']> => {
    const row = (await finance.get('/institutions/{id}/members', { path })).items.find((m) => m.name === person(key).persona.name);
    if (!row) throw new Error(`${key} is not on the roster of ${NONPROFIT.name}`);
    return row;
  };
  for (const row of NONPROFIT.roster.students) {
    const { persona } = person(row.persona);
    const member = await signedIn(target, persona);
    await seedFundingDetails(member, persona);
    const token = await inviteToken(target, row.funderEmail, ROSTER_INVITES);
    if (token) await member.post('/invites/{token}/accept', { path: { token }, idempotencyKey: `seed-${NONPROFIT.key}-join-${row.persona}` });
  }

  const home = await seedHome(target, admin, org.id);
  const holder = await rosterRow(NONPROFIT.withAccount);
  // Still `invited` means the invite link was lost with an earlier run's outbox: there is no one to open an account for.
  if (home !== undefined && holder.status !== 'invited') {
    await finance.post('/institutions/{id}/members/{memberId}/per-diem', { path: { id: org.id, memberId: holder.id }, idempotencyKey: `seed-${NONPROFIT.key}-per-diem-${NONPROFIT.withAccount}` });
  }

  const beneficiaries: SeededNonprofit['beneficiaries'] = [];
  for (const { persona } of NONPROFIT.roster.students) {
    const row = await rosterRow(persona);
    beneficiaries.push({ key: persona, status: row.status, account: row.perDiem?.account ?? 'none', card: row.perDiem?.card ?? 'none' });
  }
  const keysIn = async (role: 'admin' | 'finance'): Promise<string[]> => {
    const active = await activeStaff(proposer!, org.id, role);
    return people.filter((p) => active.has(p.partyId)).map((p) => p.persona.key);
  };
  return { id: org.id, name: org.name, admin: await keysIn('admin'), finance: await keysIn('finance'), home, beneficiaries };
}

/** The bank's form asks for the requester's public address, which this machine has none of: a documentation address (RFC 5737). */
const REQUESTER_ADDRESS = '198.51.100.4';

/** The details a per-diem open needs, set once: a stored set is left alone. */
async function seedFundingDetails(client: Client, p: Persona): Promise<void> {
  try {
    await client.get('/me/funding-details');
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) throw e;
    const [firstName, ...rest] = p.name.split(' ');
    await client.patch('/me/funding-details', { body: { firstName: firstName!, lastName: rest.join(' '), email: `${p.key}@example.test`, dateOfBirth: NONPROFIT.dateOfBirth } });
  }
}

/**
 * The home account: the non-profit's admin links its own entity, the panel has the bank approve it and puts simulated money
 * in, once. Answers the balance, or undefined when the bank no longer holds the account the database names.
 */
async function seedHome(target: SeedTarget, admin: Client, institutionId: string): Promise<bigint | undefined> {
  const path = { id: institutionId };
  let view = await admin.get('/institutions/{id}/us-banking', { path });
  if (view.status !== 'approved') {
    let formUrl: string | undefined;
    try {
      ({ formUrl } = await admin.post('/institutions/{id}/us-banking', { path, body: { holder: 'institution', usEntity: { legalName: NONPROFIT.entityName, ein: NONPROFIT.identifier } }, idempotencyKey: `seed-${NONPROFIT.key}-us-banking` }));
    } catch (e) {
      // A repeated link asks the bank about the entity it made, and a restarted stack's bank does not know it.
      if (e instanceof ApiError && e.code === 'PROVIDER_UNAVAILABLE') return undefined;
      throw e;
    }
    const entityRef = formUrl?.split('/').pop();
    if (!entityRef) throw new Error(`The US account of ${NONPROFIT.name} is ${view.status} and the link answered no application form`);
    await panelHook(target, 'institution-banking', 'decide', { entityRef });
    const decided = await admin.get('/institutions/{id}/us-banking', { path });
    if (decided.status !== 'approved') throw new Error(`The US account of ${NONPROFIT.name} is ${decided.status} after the bank's decision`);
    await panelHook(target, 'institution-banking', 'fundHome', { entityRef, minor: NONPROFIT.homeFunding.toString() });
    view = await admin.get('/institutions/{id}/us-banking', { path });
  }
  return view.balance ? BigInt(view.balance.minor) : undefined;
}

/**
 * The yeshiva's KYB (T-0621, T-0622, ADR-017): until it is approved, its deposits, allowances and payouts
 * stay shut. Compliance names Rivka (T2) its control person and signatory, runs the automated checks against
 * the KybPort simulator (the demo turns every flag on), and approves it at low risk. Then its own bank
 * account (T-0623, T-0625): Cleo records it in the registered name the identifier check found, and Carl, a
 * second compliance member, approves it, so the console can withdraw. A rerun finds each step done and
 * writes nothing. The US non-profit goes the same way, without an account of that kind (they are shekel accounts).
 */
async function seedKyb(target: SeedTarget, staff: StaffClients, institutionId: string, org: typeof INSTITUTION | typeof NONPROFIT, personas: readonly SeededPersona[]): Promise<void> {
  const compliance = await staff.client(org.compliance);
  const path = { id: institutionId };
  const record = await compliance.get('/admin/institutions/{id}/kyb', { path });
  // A yeshiva seeded before T-0625 was checked by hand, with no registered name to hold an account in.
  if (!record.checks.some((c) => c.kind === 'identifier' && c.provider !== 'compliance')) {
    const control = personas.find((r) => r.persona.key === org.kybControl);
    if (!control) throw new Error(`No ${org.kybControl} persona to name as the control person of ${org.name}`);
    if (!record.people.some((p) => p.partyId === control.partyId)) await compliance.post('/admin/institutions/{id}/kyb/people', { path, body: { fullName: control.persona.name, roles: ['control', 'signatory'], partyId: control.partyId }, idempotencyKey: `seed-${org.key}-kyb-${control.persona.key}` });
    const checked = await compliance.post('/admin/institutions/{id}/kyb/run', { path, body: { identifier: org.identifier, legalName: org.name } });
    if (checked.blocking.length) throw new Error(`The KYB checks of ${org.name} left ${checked.blocking.join(', ')}`);
  }
  if (record.decision.status !== 'approved') {
    const { decision } = await compliance.post('/admin/institutions/{id}/kyb/decisions', { path, body: { status: 'approved', risk: 'low', reasons: ['Demo seed: automated checks clear'] }, idempotencyKey: `seed-${org.key}-kyb-decision` });
    if (decision?.status !== 'approved') throw new Error(`The KYB of ${org.name} is ${decision?.status ?? 'undecided'} after the seed's decision`);
  }
  if (!('payoutIban' in org)) return;
  const accounts = (await compliance.get('/admin/institutions/{id}/payout-accounts', { path })).items;
  if (accounts[0]?.status === 'active') return;
  const account = accounts[0] ?? (await compliance.post('/admin/institutions/{id}/payout-accounts', { path, body: { iban: org.payoutIban, holderName: org.name, evidenceRef: 'demo-seed: bank account confirmation letter' }, idempotencyKey: `seed-${org.key}-payout-account` }));
  const approver = await staff.client(org.secondCompliance);
  const approved = await approver.post('/admin/payout-accounts/{id}/approve', { path: { id: account.id } });
  if (approved.status !== 'active') throw new Error(`The own account of ${org.name} is ${approved.status} after a second compliance approval`);
}

/**
 * T-1666: the category every demo persona states, as a member who already answered the member app's "Your connection to
 * Israel" step (T-1102) after sign-up. Without it sign-in routes every persona to that step, which has no skip while its
 * read succeeds, and the recordings stop there. Nothing that moves money reads it, and a review request is a separate act
 * the member must ask for, so setting it opens nothing in the console.
 */
const DEMO_RECIPIENT_CATEGORY = 'other';

/** Sets the persona's recipient profile once: a stored category is left alone, and an API with the flag off (FEATURE_OFF) has no such step to answer. */
export async function seedRecipientProfile(client: Pick<Client, 'get' | 'patch'>): Promise<void> {
  try {
    if ((await client.get('/me/recipient-profile')).category === null) await client.patch('/me/recipient-profile', { body: { category: DEMO_RECIPIENT_CATEGORY } });
  } catch (e) {
    if (e instanceof ApiError && e.code === 'FEATURE_OFF') return;
    throw e;
  }
}

async function seedPersona(target: SeedTarget, p: Persona): Promise<SeededPersona> {
  const tokens = (await signIn(target, p)) ?? (await signUp(target, p));
  const partyId = partyOf(tokens.accessToken);
  const client = memberClient(target, p, tokens.accessToken);

  // The name others see when they pay this persona (T-0531): "Avi Example" reads "Avi E.". Set once; a rerun writes nothing.
  const [firstName, ...rest] = p.name.split(' ');
  if (!(await client.get('/me/display-name')).displayName) await client.patch('/me/display-name', { body: { firstName: firstName!, ...(rest.length ? { lastName: rest.join(' ') } : {}) } });

  await seedRecipientProfile(client);

  const kyc = await client.get('/kyc/status');
  if (p.kyc !== 'none' && !(kyc.approvedTier === 'T2' || kyc.approvedTier === p.kyc)) {
    const session = await client.post('/kyc/sessions', { body: { tier: p.kyc }, idempotencyKey: `seed-${p.key}-kyc-${p.kyc}` });
    await panelHook(target, 'kyc', 'decide', { sessionId: session.sessionId, status: 'approved' });
    // The vendor's webhook, as the simulator signs it: the panel decided the session, this tells the API.
    const res = await fetch(`${apiBase(target)}/hooks/kyc`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-sim-signature': 'sim' }, body: JSON.stringify({ eventId: `seed-${p.key}-kyc-${p.kyc}`, sessionId: session.sessionId, status: 'approved' }) });
    if (!res.ok) throw new Error(`KYC webhook for ${p.key} answered ${res.status}`);
    const after = await client.get('/kyc/status');
    if (after.status !== 'approved') throw new Error(`KYC for ${p.key} is ${after.status} after the decision`);
  }

  for (const load of p.loads) {
    const res = await client.post('/loads', {
      body: { memberPartyId: partyId, amount: { minor: load.minor.toString(), currency: load.currency }, method: 'card', paymentMethodId: 'pm_ok' },
      idempotencyKey: `seed-${p.key}-load-${load.currency.toLowerCase()}`,
    });
    if (res.state !== 'settled') throw new Error(`The ${load.currency} load for ${p.key} is ${res.state}, not settled`);
  }

  const accounts = (await client.get('/accounts')).items;
  const available = (c: 'USD' | 'ILS'): bigint => BigInt(accounts.find((a) => a.currency === c)?.available.minor ?? '0');
  const cards = (await client.get('/cards')).items;
  const status = await client.get('/kyc/status');
  return { persona: p, partyId, kyc: status.approvedTier ?? 'none', usd: available('USD'), ils: available('ILS'), card: cards.at(-1)?.status ?? 'none' };
}

/** Signs in with the persona's passkey; undefined when the API does not know it yet. */
async function signIn(target: SeedTarget, p: Persona): Promise<Schemas['TokenPair'] | undefined> {
  const anon = createClient({ baseUrl: apiBase(target) });
  const deviceId = deviceIdOf(p);
  const { options } = await anon.post('/auth/passkeys/authenticate', { body: { deviceId } });
  try {
    const { tokens } = await anon.post('/auth/passkeys/authenticate', { body: { deviceId, response: wire(await (await passkeyOf(p)).authenticate(options as unknown as PasskeyAuthenticationOptions)) } });
    return tokens;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return undefined;
    throw e;
  }
}

async function signUp(target: SeedTarget, p: Persona): Promise<Schemas['TokenPair']> {
  const anon = createClient({ baseUrl: apiBase(target) });
  const started = await anon.post('/auth/otp', { body: { phone: p.phone, locale: 'en' } });
  const verified = await anon.post('/auth/otp/verify', { body: { otpId: started.otpId, code: SIM_OTP_CODE, purpose: 'register' } });
  const otpSession = createClient({ baseUrl: apiBase(target), getAccessToken: () => verified.otpSessionToken });
  const begin = { deviceId: deviceIdOf(p), deviceName: 'Demo seed', purpose: 'register' as const };
  try {
    const { options } = await otpSession.post('/auth/passkeys/register', { body: begin });
    const finish = { ...begin, response: wire(await (await passkeyOf(p)).register(options as unknown as PasskeyRegistrationOptions)) };
    const { tokens } = await otpSession.post('/auth/passkeys/register', { body: finish });
    if (!tokens) throw new Error(`Sign-up for ${p.key} returned no tokens`);
    return tokens;
  } catch (e) {
    if (e instanceof ApiError && e.code === 'IDEMPOTENCY_CONFLICT') throw new Error(`${p.phone} (${p.key}) already has an account whose passkey is not this seed's; reset the demo database`, { cause: e });
    throw e;
  }
}

/** A persona's client, signed in with its passkey; `headers` go with every call. */
async function signedIn(target: SeedTarget, p: Persona, headers?: Record<string, string>): Promise<Client> {
  const tokens = await signIn(target, p);
  if (!tokens) throw new Error(`${p.key} cannot sign in with its seeded passkey`);
  return memberClient(target, p, tokens.accessToken, headers);
}

/** A member's client: every keyed call names its key, and each money call gets a fresh passkey step-up. */
function memberClient(target: SeedTarget, p: Persona, accessToken: string, headers?: Record<string, string>): Client {
  const client: Client = createClient({
    baseUrl: apiBase(target),
    ...(headers ? { fetch: (url, init) => fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), ...headers } }) } : {}),
    getAccessToken: () => accessToken,
    getStepUpToken: async () => {
      const { options } = await client.post('/auth/step-up', { body: {} });
      const { stepUpToken } = await client.post('/auth/step-up', { body: { response: wire(await (await passkeyOf(p)).authenticate(options as unknown as PasskeyAuthenticationOptions)) } });
      if (!stepUpToken) throw new Error(`Step-up for ${p.key} returned no token`);
      return stepUpToken;
    },
    newIdempotencyKey: () => {
      throw new Error('Every seed call names its idempotency key, so a rerun replays it');
    },
  });
  return client;
}

async function panelHook(target: SeedTarget, capability: string, hook: string, args: Record<string, string>): Promise<unknown> {
  const res = await fetch(`${target.panelUrl.replace(/\/$/, '')}/ports/${capability}/hooks/${hook}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args) });
  const body = (await res.json()) as { ok?: boolean; result?: unknown; error?: string; detail?: string };
  if (!body.ok) throw new Error(`Panel hook ${capability}/${hook} failed: ${body.error ?? res.status} ${body.detail ?? ''}`.trim());
  return body.result;
}

const apiBase = (target: SeedTarget): string => {
  const base = target.apiUrl.replace(/\/$/, '');
  return base.endsWith('/v1') ? base : `${base}/v1`;
};

/** The table the seed prints: the same on every run against the same database. */
export function formatTable(result: SeedResult): string {
  const rows = result.personas;
  const head = ['persona', 'name', 'market', 'phone', 'party', 'kyc', 'USD', 'ILS', 'card', 'recordings'];
  const body = rows.map((r) => [r.persona.key, r.persona.name, r.persona.market, r.persona.phone, r.partyId, r.kyc, toDecimal(r.usd), toDecimal(r.ils), r.card, r.persona.recs.join(' ')]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((row) => row[i]!.length)));
  const line = (cells: readonly string[]): string => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ').trimEnd();
  const i = result.institution;
  const institution = i
    ? ['', `Institution: ${i.name} (${INSTITUTION.market}) ${i.id}`, `- finance staff: ${i.finance.join(', ') || 'none'}`, `- roster: ${i.rosterStatus}, ${i.rosterRows} members`, ...i.students.map((st) => `- student ${st.key}: ${st.status}`)]
    : ['', 'Institution, plans and funding: not seeded; set ADMIN_API_SIGNING_KEY and ADMIN_API_SIGNING_KID from .env.local-staff (docs/setup/demo.md)'];
  const n = result.nonprofit;
  const beneficiary = (b: SeededNonprofit['beneficiaries'][number]): string => {
    const line = `- beneficiary ${b.key}: ${b.status}`;
    if (b.status === 'invited') return `${line}, the invite link is not in the panel outbox (sent before a restart); reset the demo database`;
    if (n!.home === undefined) return line;
    if (b.account === 'none') return `${line}, no per-diem account yet`;
    return b.account === 'open' && b.card === 'issued' ? `${line}, per-diem account and card open` : `${line}, per-diem account ${b.account}, card ${b.card}`;
  };
  const nonprofit = n
    ? ['', `Non-profit: ${n.name} (${NONPROFIT.market}) ${n.id}`, `- admin: ${n.admin.join(', ') || 'none'}`, `- finance staff: ${n.finance.join(', ') || 'none'}`, n.home === undefined ? '- the per-diem accounts need a reset: the simulated bank no longer holds them (the stack restarted); reset the demo database (docs/setup/demo.md)' : `- home account: ${toDecimal(n.home)} USD${n.home === 0n ? ', the account is empty and the database needs a reset to fund a beneficiary (docs/setup/demo.md)' : ''}`, ...n.beneficiaries.map(beneficiary)]
    : [];
  const catalogue = result.catalogue ? [`Catalogue: eSIM price rule ${result.catalogue.rule}, ${result.catalogue.esimPlans} plans priced`] : [];
  const plans = result.plans ? [`Plans (demo prices): ${result.plans.map((p) => `${p.planCode} v${p.version} ${p.state}`).join(', ')}`] : [];
  const f = result.funding;
  const funding = f ? [`Funding: ${f.funder} pays ${f.member}'s ${f.planCode} v${f.planVersion} membership (${f.status})`] : [];
  const missing = MISSING.length ? ['', 'Not seeded (the contract cannot make them yet):', ...MISSING.map((m) => `- ${m.who} (${m.recs.join(', ')}): ${m.why}`)] : ['', 'Not seeded: nothing; the contract makes every persona the recordings need.'];
  return [line(head), ...body.map(line), ...institution, ...catalogue, ...plans, ...funding, ...nonprofit, ...missing].join('\n');
}

const seedConfigSchema = z.object({
  DEMO_API_URL: z.url().default(`http://localhost:${DEFAULT_PORT}`),
  DEMO_PANEL_URL: z.url().default(`http://localhost:${DEFAULT_SIMULATOR_PORT}`),
  /** The running stack's market: set it as for `pnpm dev`, whose default it shares. */
  MARKET: z.enum(['US', 'IL']).default('US'),
  /** The console's private staff key (a JWK as JSON) and kid, from .env.local-staff; optional. */
  ADMIN_API_SIGNING_KEY: z.string().optional(),
  ADMIN_API_SIGNING_KID: z.string().default('local-staff-1'),
  /**
   * With the staff key the seed also needs the running demo's database and PII keys (the staff accounts are real rows, T-1489) and
   * APP_ENV, which must be development: set the same DATABASE_URL, PII_DATA_KEY and PII_INDEX_KEY the `pnpm dev` process runs with.
   */
  APP_ENV: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  PII_DATA_KEY: z.string().optional(),
  PII_INDEX_KEY: z.string().optional(),
});

/** The staff seed's handle from the CLI's environment. Refuses a missing key or a database that is not on this machine, before it connects. */
export function staffHandleFromEnv(config: { DATABASE_URL?: string | undefined; PII_DATA_KEY?: string | undefined; PII_INDEX_KEY?: string | undefined; APP_ENV?: string | undefined }, connect: (url: string) => Database): NonNullable<SeedTarget['staff']> {
  if (!config.DATABASE_URL || !config.PII_DATA_KEY || !config.PII_INDEX_KEY) throw new Error('With ADMIN_API_SIGNING_KEY the seed also needs DATABASE_URL, PII_DATA_KEY and PII_INDEX_KEY, the ones the running demo uses (the staff accounts are real rows)');
  assertLoopbackDatabase(config.DATABASE_URL, 'DATABASE_URL for the staff seed');
  return { db: connect(config.DATABASE_URL), pii: createPiiCipher({ dataKey: new Secret(config.PII_DATA_KEY), indexKey: new Secret(config.PII_INDEX_KEY) }), appEnv: config.APP_ENV };
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const config = loadConfig(seedConfigSchema, process.env);
    const staffKey = config.ADMIN_API_SIGNING_KEY ? { jwk: JSON.parse(config.ADMIN_API_SIGNING_KEY) as JWK, kid: config.ADMIN_API_SIGNING_KID } : undefined;
    let pool: PgDatabase | undefined;
    try {
      let staff: SeedTarget['staff'];
      if (staffKey) {
        staff = staffHandleFromEnv(config, (url) => (pool = createPgDatabase(url, { max: 2 })));
      }
      process.stdout.write(`${formatTable(await seed({ apiUrl: config.DEMO_API_URL, panelUrl: config.DEMO_PANEL_URL, market: config.MARKET, staffKey, staff }))}\n`);
    } finally {
      await pool?.close();
    }
  } catch (e) {
    process.stderr.write(`seed failed: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
