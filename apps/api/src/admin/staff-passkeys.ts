// "My passkeys" (T-1501, ADR-020 sections 3 and 5; REQ-AUTH-009, REQ-AUTH-006, REQ-ADM-001): a staff member lists their own passkeys, adds a
// backup passkey or security key, and removes one but never the last. The two writes are in STAFF_STEP_UP_OPS (the guard runs before these
// handlers, with the key of THIS session), and every add and removal is one audit row in the same transaction as the change.
import { DomainError } from '@zuz/domain';
import type { Clock, PasskeyRegistrationOptions, PasskeyRegistrationResponse } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import { noContent, ok, route, type Handler, type HttpRequest } from '../http.ts';
import type { StaffAuthPort } from '../registry.ts';
import { STAFF_SESSION_IDLE_MS } from './staff-auth.ts';
import type { StaffRepository } from './staff-repository.ts';
import { requireStaff } from './staff-token.ts';

const CEREMONY_TTL_MS = 60_000;
const HINT_LENGTH = 6;
const NICKNAME_MAX = 60;
/** Only registration is needed from the staff passkey port; sign-in and step-up are other services'. */
export type StaffRegistrationLeg = Pick<StaffAuthPort, 'registrationOptions' | 'verifyRegistration'>;

export interface PasskeyView {
  /** The last 6 characters of the credential id: enough to tell two apart, never enough to use. */
  credentialIdHint: string;
  nickname?: string;
  createdAt: string;
  lastUsedAt?: string;
}
/** Registration options as the browser takes them: the port's options plus the credentials it must refuse to register twice. */
export type AddPasskeyOptions = PasskeyRegistrationOptions & { excludeCredentials: { type: 'public-key'; id: string }[] };

export const credentialIdHint = (credentialId: string): string => credentialId.slice(-HINT_LENGTH);

const invalid = (message: string): DomainError => new DomainError('VALIDATION_FAILED', message);
const notFound = (): DomainError => new DomainError('NOT_FOUND', 'Passkey not found');
const lastOne = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'Add another passkey before removing this one');
const alreadyOnAccount = (): DomainError => new DomainError('IDEMPOTENCY_CONFLICT', 'That passkey is already on your account');

export interface PasskeyContext {
  staffId: string;
  /** `staffStepUpKey(session id)` (a staff principal's `sessionId`): the key of the registration ceremony and of the session that must still be live. */
  key: string;
}

/** The nickname as stored: trimmed, 1 to 60 characters, no control characters (it is shown back in the console, and it is untrusted text). */
export function parseNickname(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw invalid('nickname must be a string');
  const n = v.trim();
  if ([...n].length < 1 || [...n].length > NICKNAME_MAX) throw invalid(`nickname must be 1 to ${NICKNAME_MAX} characters`);
  if (/\p{C}/u.test(n)) throw invalid('nickname must not contain control characters');
  return n;
}

interface PasskeyRow {
  credential_id: string;
  nickname: string | null;
  created_at: Date;
  last_used_at: Date | null;
}
const view = (r: PasskeyRow): PasskeyView => ({
  credentialIdHint: credentialIdHint(r.credential_id),
  ...(r.nickname !== null ? { nickname: r.nickname } : {}),
  createdAt: new Date(r.created_at).toISOString(),
  ...(r.last_used_at !== null ? { lastUsedAt: new Date(r.last_used_at).toISOString() } : {}),
});

const livePasskeys = (repo: StaffRepository, staffId: string, lock = false): Promise<{ rows: PasskeyRow[] }> =>
  repo.db.query<PasskeyRow>(`select credential_id, nickname, created_at, last_used_at from identity.staff_passkey where staff_id = $1 and revoked_at is null order by created_at, credential_id ${lock ? 'for update' : ''}`, [staffId]);

export class StaffPasskeyService {
  private readonly repo: StaffRepository;
  private readonly port: StaffRegistrationLeg;
  private readonly audit: AuditService;
  private readonly clock: Clock;
  constructor(deps: { repo: StaffRepository; port: StaffRegistrationLeg; audit: AuditService; clock: Clock }) {
    this.repo = deps.repo;
    this.port = deps.port;
    this.audit = deps.audit;
    this.clock = deps.clock;
  }

  /** The caller's own live passkeys: the query is scoped to the staff id from the verified token, never to anything the caller sends. */
  async list(staffId: string): Promise<PasskeyView[]> {
    return (await livePasskeys(this.repo, staffId)).rows.map(view);
  }

  /** Registration options for the caller's session, with every live passkey of the account in `excludeCredentials`; saved as this session's `staff_registration` ceremony. */
  async start(ctx: PasskeyContext): Promise<{ options: AddPasskeyOptions }> {
    const now = this.clock.now();
    const session = await this.repo.findSessionById(ctx.key.slice('staff:'.length));
    if (!session || session.staffId !== ctx.staffId || session.status !== 'active') throw new DomainError('UNAUTHENTICATED', 'Staff session not valid');
    const live = await livePasskeys(this.repo, ctx.staffId);
    const base = await this.port.registrationOptions({ id: ctx.staffId, name: session.displayName });
    const options: AddPasskeyOptions = { ...base, excludeCredentials: live.rows.map((r) => ({ type: 'public-key' as const, id: r.credential_id })) };
    await this.repo.saveCeremony({ kind: 'staff_registration', key: ctx.key, staffId: ctx.staffId, options, now, staleBefore: new Date(now.getTime() - CEREMONY_TTL_MS) });
    return { options };
  }

  /** Verifies the authenticator's response against this session's ceremony (one use, 60 seconds) and adds the passkey; the audit row joins the transaction. */
  async finish(ctx: PasskeyContext, response: PasskeyRegistrationResponse, nickname: string | undefined): Promise<{ passkey: PasskeyView }> {
    const now = this.clock.now();
    const pending = await this.repo.takeCeremony('staff_registration', ctx.key, now);
    if (!pending || pending.staffId !== ctx.staffId || now.getTime() - pending.issuedAt.getTime() > CEREMONY_TTL_MS) throw new DomainError('UNAUTHENTICATED', 'Passkey registration could not be verified');
    let cred;
    try {
      cred = await this.port.verifyRegistration(pending.options as PasskeyRegistrationOptions, response);
    } catch {
      throw new DomainError('UNAUTHENTICATED', 'Passkey registration could not be verified');
    }
    try {
      return await this.insert(ctx, cred, nickname, now);
    } catch (e) {
      // Two registrations of one credential id racing (the id is the primary key): the loser is the same 409 as the duplicate check, not a 500.
      // Only the passkey table's own key: the audit row joins the transaction, and its unique violation (a chain race) is not a duplicate passkey (T-1628).
      const pg = e as { code?: unknown; constraint?: unknown };
      if (pg.code === '23505' && pg.constraint === 'staff_passkey_pkey') throw alreadyOnAccount();
      throw e;
    }
  }

  private insert(ctx: PasskeyContext, cred: { credentialId: string; publicKey: string; counter: number }, nickname: string | undefined, now: Date): Promise<{ passkey: PasskeyView }> {
    return this.repo.transaction(async (tx) => {
      // Lock order as sign-in and step-up: the account row, then the session (shared), then the passkey rows.
      if ((await tx.lockAccount(ctx.staffId)) !== 'active' || !(await tx.sessionLiveFor(ctx.key.slice('staff:'.length), ctx.staffId, now, STAFF_SESSION_IDLE_MS))) throw new DomainError('UNAUTHENTICATED', 'Staff session not valid');
      if (await tx.findPasskey(cred.credentialId)) throw alreadyOnAccount(); // a revoked one too: the id stays taken, and the answer says nothing about whose it was
      const row = await tx.db.query<PasskeyRow>(
        `insert into identity.staff_passkey (credential_id, staff_id, public_key, counter, nickname, created_at) values ($1, $2, $3, $4, $5, $6) returning credential_id, nickname, created_at, last_used_at`,
        [cred.credentialId, ctx.staffId, Buffer.from(cred.publicKey, 'base64url'), cred.counter, nickname ?? null, now],
      );
      await this.audit.record({ actorId: ctx.staffId, actorRole: 'zuz_staff', action: 'zuz_staff.passkey_added', subject: ctx.staffId, reason: 'Added a passkey', payload: { credentialIdHint: credentialIdHint(cred.credentialId) } }, now, tx.db);
      return { passkey: view(row.rows[0]!) };
    });
  }

  /**
   * Revokes one of the caller's own live passkeys, named by its hint, with reason `self`; never the last. The account row is locked first, so two
   * removals racing on a two-passkey account serialise and the second sees one left. Another account's passkey is never found, so it is 404.
   */
  async remove(staffId: string, hint: string): Promise<void> {
    const now = this.clock.now();
    await this.repo.transaction(async (tx) => {
      if ((await tx.lockAccount(staffId)) !== 'active') throw new DomainError('UNAUTHENTICATED', 'Staff session not valid');
      const live = (await livePasskeys(tx, staffId, true)).rows;
      const named = hint.length === HINT_LENGTH ? live.filter((r) => credentialIdHint(r.credential_id) === hint) : [];
      if (named.length === 0) throw notFound();
      if (named.length > 1) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Two of your passkeys end with the same characters, so this one cannot be picked out here', { reason: 'ambiguous_hint' });
      if (live.length <= 1) throw lastOne();
      const r = await tx.db.query(`update identity.staff_passkey set revoked_at = $3, revoked_reason = 'self' where credential_id = $1 and staff_id = $2 and revoked_at is null returning credential_id`, [named[0]!.credential_id, staffId, now]);
      if (r.rowCount !== 1) throw notFound();
      await this.audit.record({ actorId: staffId, actorRole: 'zuz_staff', action: 'zuz_staff.passkey_revoked', subject: staffId, reason: 'Removed a passkey', payload: { credentialIdHint: hint, reason: 'self' } }, now, tx.db);
    });
  }
}

const objectOrUndefined = (v: unknown): Record<string, unknown> | undefined => {
  if (v === undefined) return undefined;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw invalid('response must be an object');
  return v as Record<string, unknown>;
};

/** The staff principal with a session id, as the guard saw it: a token without `sid` cannot hold a step-up and is refused. */
function sessionOf(req: HttpRequest): PasskeyContext {
  const p = requireStaff(req);
  if (p.subject === undefined || p.sid === undefined) throw new DomainError('UNAUTHENTICATED', 'Staff session required');
  return { staffId: p.subject, key: p.sessionId };
}

export function staffPasskeyHandlers(service: StaffPasskeyService): Record<string, Handler> {
  const listStaffPasskeys: Handler = async (req) => {
    const ctx = sessionOf(req);
    return ok({ items: await service.list(ctx.staffId) });
  };

  const addStaffPasskey: Handler = async (req) => {
    const ctx = sessionOf(req);
    const b = req.body;
    if (b === null || typeof b !== 'object' || Array.isArray(b)) throw invalid('Body must be a JSON object');
    for (const k of Object.keys(b)) if (k !== 'nickname' && k !== 'response') throw invalid('Unknown field in body');
    const body = b as Record<string, unknown>;
    const nickname = parseNickname(body['nickname']);
    const response = objectOrUndefined(body['response']) as PasskeyRegistrationResponse | undefined;
    return ok(response ? await service.finish(ctx, response, nickname) : await service.start(ctx));
  };

  const removeStaffPasskey: Handler = async (req) => {
    const ctx = sessionOf(req);
    await service.remove(ctx.staffId, req.params['credentialId'] ?? '');
    return noContent();
  };

  return { listStaffPasskeys: route(listStaffPasskeys), addStaffPasskey: route(addStaffPasskey), removeStaffPasskey: route(removeStaffPasskey) };
}
