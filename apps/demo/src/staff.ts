// The demo's Zuz staff as real staff accounts (T-1489, REQ-AUTH-009, ADR-020 sections 3, 5, 6). The two admins arrive the only way an admin can:
// through founding codes (the bootstrap's `issueFoundingInvites`), each enrolling with a simulator passkey through `POST /admin/auth/enrol`.
// Every other persona (finance, compliance, support) is written by `seedStaffAccount`, a demo-only helper: an `invited` account with its roles
// and an `invite` code tied to a demo approval that the two admins proposed and approved through `ApprovalService`, then enrolled the same way.
// Not through `/admin/team` (T-1488 grants only `admin` until T-1494): until then these personas are effectively admins in the demo, and no
// deployed environment has a non-admin staff member. A rerun finds each account by e-mail and only checks that its passkey signs in.
//
// Development only: nothing here runs unless the environment name is `development` or `test` (this file lives in apps/demo, which no image
// ships, and checks anyway). A founding code, a session secret, a passkey key and a token are used and never printed or logged.
import { randomUUID } from 'node:crypto';
import { importJWK, SignJWT, type JWK } from 'jose';
import { CONSOLE_AUDIENCE } from '@zuz/api/admin/console-assertion';
import { StaffRepository } from '@zuz/api/admin/staff-repository';
import { inviteHash, INVITE_TTL_MS, newInviteCode } from '@zuz/api/admin/staff-invites';
import { STAFF_AUDIENCE, STAFF_ISSUER } from '@zuz/api/admin/staff-token';
import { ApprovalService } from '@zuz/api/approvals/service';
import { roleStanding } from '@zuz/api/approvals/standing';
import { issueFoundingInvites } from '@zuz/api/bootstrap/bootstrap';
import type { PiiCipher } from '@zuz/api/crypto/pii';
import type { Database } from '@zuz/api/db';
import { uuidv7 } from '@zuz/domain';
import type { PasskeyAuthenticationOptions, PasskeyRegistrationOptions } from '@zuz/ports';
import { createClient } from '@zuz/sdk';
import { staffPasskeyOf, type StaffPersona } from './personas.ts';

/** What the seed needs to reach the staff tables: the database, the API's PII cipher (same keys as the API's), and the environment's name. */
export interface StaffEnv {
  db: Database;
  pii: PiiCipher;
  /** `APP_ENV` of the process that seeds; anything but `development` or `test` refuses. */
  appEnv: string | undefined;
}

export interface StaffKey {
  jwk: JWK;
  kid: string;
}

/** The API the seed talks to, with or without /v1. */
export interface StaffTarget {
  apiUrl: string;
}

/** One sign-in: the account, its live session and the secret that proves it. The secret is a credential: never log it. */
export interface StaffSignIn {
  sub: string;
  staffId: string;
  sessionId: string;
  sessionSecret: string;
  /** The roles the account holds, as the API answered them (the token carries exactly these). */
  roles: readonly string[];
}

export interface StaffApprovers {
  /** Staff ids (the accounts' own ids) of two different admins: the demo approval's proposer and approver. */
  proposer: string;
  approver: string;
}

const DEV_ENVS: readonly (string | undefined)[] = ['development', 'test'];

function assertDemoEnv(appEnv: string | undefined, what: string): void {
  if (!DEV_ENVS.includes(appEnv)) throw new Error(`refused: ${what} runs only when APP_ENV is development or test (got ${appEnv ? JSON.stringify(appEnv) : 'nothing'}); staff in a deployed environment arrive through founding codes and /admin/team`);
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** The demo's passkey seeds are public: refuse any address that is not this machine, whatever APP_ENV says. Names the use, never the URL. */
export function assertLoopback(url: string, what: string): void {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`refused: ${what} is not a URL`);
  }
  if (!LOOPBACK.has(host)) throw new Error(`refused: ${what} must be on this machine (localhost, 127.0.0.1 or ::1); the demo staff use public passkey seeds`);
}

/**
 * `assertLoopback` for a Postgres URL, which `pg` reads more loosely than a URL parser: a `host` or `hostaddr` query parameter replaces the
 * host (any letter case), and with no host in the URL `pg` takes PGHOST or PGHOSTADDR from the environment. All of those are refused unless
 * they name this machine, so the checked host is the one `pg` connects to.
 */
export function assertLoopbackDatabase(url: string, what: string, env: Readonly<Record<string, string | undefined>> = process.env): void {
  const hostless = /^[a-z][a-z0-9+.-]*:\/\/([^/@]*@)?(\/|\?|$)/i.test(url); // `postgres:///club`, `postgres://u:p@/club`
  let parsed: URL;
  try {
    parsed = new URL(hostless ? url.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@]*@)?/i, '$1placeholder') : url);
  } catch {
    throw new Error(`refused: ${what} is not a URL`);
  }
  for (const k of parsed.searchParams.keys()) {
    if (['host', 'hostaddr'].includes(k.toLowerCase())) throw new Error(`refused: ${what} must not set host or hostaddr in its query; the demo staff use public passkey seeds`);
  }
  if (hostless) {
    for (const name of ['PGHOST', 'PGHOSTADDR']) {
      const v = env[name];
      if (v && !LOOPBACK.has(v)) throw new Error(`refused: ${what} names no host and ${name} is not on this machine; the demo staff use public passkey seeds`);
    }
    return;
  }
  assertLoopback(url, what);
}

export const apiBase = (target: StaffTarget): string => {
  const base = target.apiUrl.replace(/\/$/, '');
  return base.endsWith('/v1') ? base : `${base}/v1`;
};

/** The console's 60-second assertion, the only credential the public staff-auth routes take (ADR-020 section 3). */
async function consoleAssertion(key: StaffKey, at: Date = new Date()): Promise<string> {
  const now = Math.floor(at.getTime() / 1000);
  return new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: key.kid }).setIssuer(STAFF_ISSUER).setAudience(CONSOLE_AUDIENCE).setSubject('demo-seed').setIssuedAt(now).setExpirationTime(now + 60).sign(await importJWK(key.jwk, 'ES256'));
}

/** One call to a staff-auth route as the console. A failure names the route and the problem code, never a body that could hold a secret. */
async function authCall<T>(target: StaffTarget, key: StaffKey, path: string, body: unknown, now?: Date): Promise<T> {
  const res = await fetch(`${apiBase(target)}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await consoleAssertion(key, now)}` }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) {
    let code = '';
    try {
      code = String((JSON.parse(text) as { code?: unknown }).code ?? '');
    } catch {
      // not JSON: the status alone
    }
    throw new Error(`${path} answered ${res.status}${code ? ` ${code}` : ''}`);
  }
  return JSON.parse(text) as T;
}

/** Enrols a persona's simulator passkey with its code (founding or invite): the options, then the signed registration. */
async function enrol(target: StaffTarget, key: StaffKey, persona: StaffPersona, code: string): Promise<void> {
  const { options } = await authCall<{ options: PasskeyRegistrationOptions }>(target, key, '/admin/auth/enrol', { code });
  const response = await (await staffPasskeyOf(persona.sub)).register(options);
  await authCall(target, key, '/admin/auth/enrol', { code, response });
}

/** Signs a persona in with its passkey through `/admin/auth/sign-in` (a discoverable credential: the account comes back with the session). */
export async function staffSignIn(target: StaffTarget, key: StaffKey, sub: string, now?: Date): Promise<StaffSignIn> {
  const attemptId = `seed-${randomUUID()}`;
  const { options } = await authCall<{ options: PasskeyAuthenticationOptions }>(target, key, '/admin/auth/sign-in', { attemptId }, now);
  const response = await (await staffPasskeyOf(sub)).authenticate(options);
  const done = await authCall<{ sessionSecret: string; session: { sessionId: string; staffId: string; roles: string[] } }>(target, key, '/admin/auth/sign-in', { attemptId, response }, now);
  return { sub, staffId: done.session.staffId, sessionId: done.session.sessionId, sessionSecret: done.sessionSecret, roles: done.session.roles };
}

/** The console's 5-minute staff token for a session (ADR-020 section 3): `sub` the staff id, `sid` the session, the roles the account holds. */
export async function staffToken(session: StaffSignIn, key: StaffKey, now: Date = new Date()): Promise<string> {
  const at = Math.floor(now.getTime() / 1000);
  return new SignJWT({ roles: [...session.roles], sid: session.sessionId }).setProtectedHeader({ alg: 'ES256', kid: key.kid }).setIssuer(STAFF_ISSUER).setAudience(STAFF_AUDIENCE).setSubject(session.staffId).setIssuedAt(at).setExpirationTime(at + 300).sign(await importJWK(key.jwk, 'ES256'));
}

type Client = ReturnType<typeof createClient>;

function clientOf(target: StaffTarget, key: StaffKey, session: StaffSignIn): Client {
  return createClient({
    baseUrl: apiBase(target),
    getAccessToken: () => staffToken(session, key),
    // The guarded operations (T-1495) need a fresh staff step-up: the real ceremony as this persona, signed with the session's own token.
    getStepUpToken: async () => {
      const call = async (body: unknown): Promise<{ options?: PasskeyAuthenticationOptions; stepUpToken?: string }> => {
        const res = await fetch(`${apiBase(target)}/admin/auth/step-up`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${await staffToken(session, key)}` }, body: JSON.stringify(body) });
        if (!res.ok) throw new Error(`/admin/auth/step-up answered ${res.status}`);
        return (await res.json()) as { options?: PasskeyAuthenticationOptions; stepUpToken?: string };
      };
      const begun = await call({});
      if (!begun.options) throw new Error(`Step-up for ${session.sub} returned no options`);
      const done = await call({ response: await (await staffPasskeyOf(session.sub)).authenticate(begun.options) });
      if (!done.stepUpToken) throw new Error(`Step-up for ${session.sub} returned no token`);
      return done.stepUpToken;
    },
    newIdempotencyKey: () => {
      throw new Error('Every seed call names its idempotency key, so a rerun replays it');
    },
  });
}

/** A staff client for a persona: signs in through the API with its passkey, then signs 5-minute tokens for that session. Roles come from the account. */
export async function staffClient(target: StaffTarget, key: StaffKey, sub: string): Promise<Client> {
  return clientOf(target, key, await staffSignIn(target, key, sub));
}

/** The clients of one seed run: a persona signs in once per run (a rerun signs in again, which is what proves its credential). */
export function staffClients(target: StaffTarget, key: StaffKey): { client(sub: string): Promise<Client> } {
  const made = new Map<string, Promise<Client>>();
  return { client: (sub) => made.get(sub) ?? made.set(sub, staffClient(target, key, sub)).get(sub)! };
}

/**
 * The demo-only write for a non-admin persona (T-1489): an `invited` account with its roles, and an `invite` code whose approval two demo
 * admins decided through `ApprovalService` (so the schema's founding-iff-no-approval rule holds with real rows). Never an admin: admins arrive only
 * through founding codes. An account already `active` needs no code (`code` is absent); one still `invited` gets a fresh code. Returns the code once,
 * for the caller to enrol with; it is never logged here.
 */
export async function seedStaffAccount(env: StaffEnv, persona: StaffPersona, roles: readonly string[], now: Date, approvers: StaffApprovers): Promise<{ staffId: string; code?: string }> {
  assertDemoEnv(env.appEnv, 'seedStaffAccount');
  if (roles.includes('admin')) throw new Error(`refused: ${persona.sub} is an admin; admins arrive only through founding codes`);
  if (roles.length === 0) throw new Error(`refused: ${persona.sub} has no role`);
  if (approvers.proposer === approvers.approver) throw new Error('refused: the demo approval needs two different admins');
  const repo = new StaffRepository(env.db, env.pii);
  const approvals = new ApprovalService(env.db, roleStanding);
  return repo.transaction(async (tx) => {
    const found = await tx.findAccountByEmail(persona.email);
    if (found?.status === 'active') return { staffId: found.id };
    if (found && found.status !== 'invited') throw new Error(`${persona.sub} exists but is ${found.status}; reset the demo database`);
    const staffId = found?.id ?? (await tx.createAccount({ displayName: persona.name, email: persona.email, status: 'invited', createdVia: 'invite', now }));
    // A rerun on a still-invited account keeps its roles' approval and only replaces the lost code; it never writes a second approval.
    const earlier = found && (await tx.db.query<{ id: string }>(`select id from ops.approval_request where kind = 'zuz_staff_change' and status = 'approved' and subject like $1 order by created_at desc, id desc limit 1`, [`zuz_staff:${staffId}:%`])).rows[0];
    if (found && !earlier) throw new Error(`${persona.sub} is invited without an approved demo approval; reset the demo database`);
    let approvalId = earlier ? earlier.id : '';
    if (!found) {
      // Two admins decide a staff change: the proposer's request counts as the first approval, the second admin's decision approves it.
      const proposer = { partyId: approvers.proposer, role: 'admin' };
      const request = await approvals.request({ kind: 'zuz_staff_change', subject: `zuz_staff:${staffId}:${uuidv7(now)}`, scope: 'platform', requestedBy: proposer, payload: { staffId, change: 'invite', roles: [...roles].sort(), proposedBy: approvers.proposer } }, now, { tx: tx.db });
      const approved = await approvals.decide(request.id, { partyId: approvers.approver, role: 'admin' }, 'approve', now, { expectedKind: 'zuz_staff_change', tx: tx.db });
      if (approved.status !== 'approved') throw new Error(`The demo approval for ${persona.sub} is ${approved.status} after two admins`);
      approvalId = approved.id;
      for (const role of roles) await tx.grantRole({ staffId, role, now, approvalId });
    }
    await tx.revokeInvitesOf(staffId, now);
    const code = newInviteCode();
    await tx.createInvite({ staffId, kind: 'invite', codeHash: inviteHash(code), issuedAt: now, expiresAt: new Date(now.getTime() + INVITE_TTL_MS), approvalId });
    return { staffId, code };
  });
}

/**
 * Seeds the personas as staff accounts and returns the staff id of each, by persona key (`sub`). The admins first, through the founding window
 * (it closes itself when the second enrols); then the others, with the first two admins as the demo approval's proposer and approver. A persona
 * whose account is already active is only signed in, which refuses if its passkey is not the demo's (reset the demo database).
 */
export async function seedStaff(env: StaffEnv, target: StaffTarget, key: StaffKey, personas: readonly StaffPersona[], now: Date): Promise<Record<string, string>> {
  assertDemoEnv(env.appEnv, 'the staff seed');
  assertLoopback(target.apiUrl, 'the API the staff seed talks to');
  const repo = new StaffRepository(env.db, env.pii);
  const ids: Record<string, string> = {};
  const adminPersonas = personas.filter((p) => p.roles.includes('admin'));
  if (adminPersonas.length < 2) throw new Error('The demo needs two admin personas: the founding window and the two-person rule both need two');

  const statusOf = async (p: StaffPersona) => repo.findAccountByEmail(p.email);
  // Founding: only while an admin persona is not yet active. The bootstrap decides whether the window is open.
  if ((await Promise.all(adminPersonas.map(statusOf))).some((a) => a?.status !== 'active')) {
    const { issued } = await issueFoundingInvites(env.db, env.pii, adminPersonas.map((p) => p.email), now);
    for (const p of adminPersonas) {
      const account = await statusOf(p);
      const invite = account && issued.find((i) => i.staffId === account.id);
      if (invite) await enrol(target, key, p, invite.code);
    }
  }
  for (const p of adminPersonas) {
    const account = await statusOf(p);
    if (account?.status !== 'active') throw new Error(`${p.sub} is not an active admin and the founding window did not enrol it; reset the demo database`);
    ids[p.sub] = account.id;
  }
  const approvers: StaffApprovers = { proposer: ids[adminPersonas[0]!.sub]!, approver: ids[adminPersonas[1]!.sub]! };

  for (const p of personas.filter((x) => !x.roles.includes('admin'))) {
    const { staffId, code } = await seedStaffAccount(env, p, p.roles, now, approvers);
    if (code) await enrol(target, key, p, code);
    ids[p.sub] = staffId;
  }
  // Every persona signs in with the demo's passkey: a first run proves its enrolment, a rerun proves the credential is still the same one.
  for (const p of personas) {
    try {
      await staffSignIn(target, key, p.sub);
    } catch (e) {
      throw new Error(`${p.sub} cannot sign in with its demo passkey (${e instanceof Error ? e.message : 'unknown'}); reset the demo database`, { cause: e });
    }
  }
  return ids;
}
