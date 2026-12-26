// Directory deprovisioning (T-0790, REQ-AUTH-008): a signed WorkOS `dsync.user.deleted` (or `dsync.user.updated` with the user inactive)
// removes the linked staff member from the institution and ends their sessions, within one request. Dark behind `auth.orgSso`.
// - The INSTITUTION comes from the directory id of the event, mapped through the per-organisation configuration; never from the
//   payload's free text. Names, emails and groups in an event are untrusted and are neither logged nor acted on.
// - The staff row is found only through the live link of (that institution, the IdP subject). A stale link whose party now works at
//   another institution never touches that membership: the update is scoped to the event's institution.
// - Row, audit rows and unlink commit together. Role and sessions follow after the commit and are idempotent; a replay of an event
//   whose audit row exists finishes them, so a crash between the steps never leaves a removed person with access.
// - A link being written for the removed subject is waited for, and the sessions end behind the account row lock (T-2110): a sign-in
//   shares that row, so it either commits first and is ended with the rest, or reads the ended link.
// - `create` and `update` events never grant or raise anything. The last active admin is removed anyway (the IdP is the authority):
//   an `institution.admin.none` audit row and a notification make that visible.
// - The removal's transaction takes the institution's admin lock first, then the link's row, then the person's lock, and asks
//   `otherActiveAdmins` behind it (T-2250; docs/ops/lock-order.md): an admin whose account is closed is not active.
import { createHash } from 'node:crypto';
import { DomainError, guarded, type Metrics } from '@zuz/domain';
import { OrgIdPError, parseWebhookSignature, webhookTimestampFresh, type NotifyPort, type OrgIdPPort, type ScimEvent } from '@zuz/ports';
import { AuditService } from '../audit/service.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import type { TokenService } from '../auth/tokens.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import type { InboundEvent } from '../webhooks/store.ts';
import { simulatorVerifier, type Verified, type WebhookVerifier } from '../webhooks/verify.ts';
import { getMarker, putMarker } from '../ops/workflow-marker.ts';
import { lockInstitutionAdmins, lockStaffPerson, ORG_ROLE, otherActiveAdmins } from '../admin/institutions.ts';
import { linkLockKey, StaffIdpLinks } from './staff-idp-link.ts';
import type { InstitutionTeam } from './team.ts';

export const ORG_SSO_FLAG = 'auth.orgSso';
export const DEPROVISION_PROVIDER = 'workos';
const PROMISE_MS = 15 * 60_000;
/**
 * The key a removal's markers hang on: the institution and the sha256 of the event id (a signed event id has no length limit and `kind` is a
 * btree key). The SQL twin is `institution || ':' || encode(sha256(convert_to(event_id, 'UTF8')), 'hex')`.
 */
export const removalKey = (institutionId: string, eventId: string): string => `${institutionId}:${createHash('sha256').update(eventId).digest('hex')}`;
const SYSTEM = { actorId: '00000000-0000-7000-8000-000000000000', actorRole: 'system' };
/** The institution roles a session can carry (`org_staff`, `org_finance`, `org_admin`): a bounded finish revokes any session holding one. */
const ORG_ROLES: ReadonlySet<string> = new Set(Object.values(ORG_ROLE));
const inTx = (tx: SqlClient): Database => ({ query: tx.query, transaction: async (fn) => fn(tx) });

export interface DirectoryOrg {
  institutionId: string;
  scimBearer: string;
}
export type DirectoryResolver = (directoryId: string | undefined) => DirectoryOrg | undefined;

/** Directory id to institution, from the institution-keyed organisation records. A directory two institutions claim resolves to nothing. */
export function directoryResolver(orgs: Readonly<Record<string, { directoryId?: string | undefined; scimBearer: string }>> = {}): DirectoryResolver {
  const byDirectory = new Map<string, DirectoryOrg | null>();
  for (const [institutionId, o] of Object.entries(orgs)) {
    if (!o.directoryId) continue;
    byDirectory.set(o.directoryId, byDirectory.has(o.directoryId) ? null : { institutionId, scimBearer: o.scimBearer });
  }
  return (directoryId) => (directoryId ? (byDirectory.get(directoryId) ?? undefined) : undefined);
}

/** The institutions whose per-organisation record names a directory id that no other institution claims (a shared one resolves to nothing). */
export function directoryInstitutions(orgs: Readonly<Record<string, { directoryId?: string | undefined }>> = {}): string[] {
  const claims = new Map<string, string[]>();
  for (const [institutionId, o] of Object.entries(orgs)) if (o.directoryId) claims.set(o.directoryId, [...(claims.get(o.directoryId) ?? []), institutionId]);
  return [...claims.values()].filter((ids) => ids.length === 1).map((ids) => ids[0]!);
}

export interface StaffDeprovisionDeps {
  db: Database;
  audit: AuditService;
  links: Pick<StaffIdpLinks, 'find'>;
  team: Pick<InstitutionTeam, 'deactivate' | 'clearOrgRole'>;
  tokens: Pick<TokenService, 'revokeAll'>;
  /** The identity store: the sessions are ended in its transaction, behind the account row lock. */
  sessions: Pick<IdentityRepository, 'withTransaction'>;
  flags: FeatureFlags;
  port: () => OrgIdPPort;
  /** The `org-idp` binding's mode: `sim` takes the simulators' signature header, anything else the adapter's own check. */
  mode: () => string | undefined;
  directories: DirectoryResolver;
  notify: NotifyPort;
  /** Where Zuz staff are told an institution lost its last admin; none configured means the audit row alone. */
  alertTo?: string | undefined;
  /** Institutions whose directory the drift sweep may read: those with a directory id no other institution claims. */
  institutions?: readonly string[];
  metrics: Metrics;
  now: () => Date;
}

export interface Done {
  institutionId: string;
  partyId: string;
  eventId: string;
  adminNone: boolean;
}

const lower = (h: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** The directory id the event names; read only to look the institution up, never trusted for anything else. */
const directoryIdOf = (payload: unknown): string | undefined => {
  if (!isRecord(payload)) return undefined;
  const d = (isRecord(payload['data']) ? payload['data']['directory_id'] : undefined) ?? payload['directoryId'];
  return typeof d === 'string' && d.length <= 200 ? d : undefined;
};

export class StaffDeprovisioner {
  private readonly d: StaffDeprovisionDeps;
  private readonly metrics: Metrics;
  constructor(deps: StaffDeprovisionDeps) {
    this.d = deps;
    this.metrics = guarded(deps.metrics);
  }

  /** The institutions the drift sweep covers (empty when no per-organisation record names a directory). */
  institutions(): readonly string[] {
    return this.d.institutions ?? [];
  }

  /** Flag off: the route does not exist (404, nothing stored). Otherwise the signature, then the event id. */
  verifier(): WebhookVerifier {
    return {
      verify: async (headers, rawBody, now): Promise<Verified> => {
        if (!(await this.d.flags.isOn(ORG_SSO_FLAG))) throw new DomainError('NOT_FOUND', 'Unknown provider');
        if (this.d.mode() === 'sim') return simulatorVerifier.verify(headers, rawBody, now);
        let payload: unknown;
        try {
          payload = JSON.parse(rawBody);
        } catch {
          return { ok: false, eventId: '', payload: undefined, reason: 'malformed json' };
        }
        const id = isRecord(payload) ? (payload['id'] ?? payload['eventId']) : undefined;
        const eventId = typeof id === 'string' ? id : '';
        const header = lower(headers)['workos-signature'];
        if (!header) return { ok: false, eventId, payload, reason: 'missing signature' };
        const port = this.d.port() as { verifyWebhookSignature?: (h: string, raw: string) => boolean };
        let ok: boolean;
        try {
          ok = typeof port.verifyWebhookSignature === 'function' && port.verifyWebhookSignature(header, rawBody);
        } catch {
          ok = false;
        }
        if (ok) return { ok, eventId, payload };
        // `t` is in MILLISECONDS (the adapter's reader is the same helper): a well-formed header outside the window is stale, anything else is bad.
        const sig = parseWebhookSignature(header);
        return { ok: false, eventId, payload, reason: sig && !webhookTimestampFresh(sig.tMs, now.getTime()) ? 'stale timestamp' : 'bad signature' };
      },
    };
  }

  /** A failure leaves the event pending for replay; every step is idempotent. */
  async process(event: InboundEvent): Promise<void> {
    if (!(await this.d.flags.isOn(ORG_SSO_FLAG))) throw new Error('auth.orgSso is off: the event stays pending');
    const org = this.d.directories(directoryIdOf(event.payload));
    if (!org) return; // an unknown directory moves nothing
    // Anything that is not a user event (a group or directory event, signed and routine) is a clean no-op.
    const kind = isRecord(event.payload) ? event.payload['event'] : undefined;
    if (typeof kind === 'string' && !kind.startsWith('dsync.user.')) return;
    let ev: ScimEvent;
    try {
      ev = await this.d.port().parseScimEvent(org.institutionId, org.scimBearer, event.payload);
    } catch (e) {
      if (e instanceof OrgIdPError && e.code !== 'PROVIDER_UNAVAILABLE') {
        // The adapter refused a signed event (malformed, unknown organisation, another organisation's, a bad bearer). The metric is the
        // signal, labelled by the closed error code only; the event is processed and LEAVES the queue, because a refusal can never
        // succeed on retry and refused events would otherwise starve every provider's replay. Only a transient failure stays pending.
        this.metrics.put({ 'staff.deprovision_refused': 1 }, { reason: e.code.toLowerCase() });
        return;
      }
      throw e;
    }
    if (!(ev.op === 'deactivate' || (ev.op === 'update' && !ev.active))) return; // create and update never grant or raise
    const now = this.d.now();
    const lagMs = now.getTime() - Date.parse(ev.occurredAt);
    if (lagMs > PROMISE_MS) this.metrics.put({ 'staff.deprovision_lag_s': lagMs / 1000 });

    await this.remove(org.institutionId, ev.subject, event.eventId, now, { reason: `Directory event ${event.eventId}` });
  }

  /**
   * THE removal, shared by the webhook (T-0790) and the drift sweep (T-0791): the live link of (institution, subject) finds the party;
   * row, audit and unlink commit together, then role and sessions follow. `eventId` is the idempotency key: a repeat finds its own audit
   * row and only finishes what it left undone. True iff this call or an earlier pass of the same key removed someone.
   */
  async remove(institutionId: string, subject: string, eventId: string, now: Date, how: { reason: string; payload?: Record<string, unknown>; linkId?: string }): Promise<boolean> {
    const prior = await this.prior(eventId, institutionId);
    if (prior) {
      await this.finish(prior);
      return true;
    }
    // A link being written for this subject is waited for (T-2110): its completion holds the subject's key until it commits.
    await this.d.db.transaction(async (tx) => void (await tx.query('select pg_advisory_xact_lock($1::bigint)', [linkLockKey('subject', institutionId, subject)])));
    const partyId = await this.d.links.find(institutionId, subject);
    if (!partyId) return false;
    const done = await this.deprovision(institutionId, subject, eventId, now, how);
    if (done) {
      await this.finish(done);
      return true;
    }
    // The link was gone inside the transaction: a concurrent delivery of this same event committed first. If its post-commit steps
    // failed, the router would mark THIS delivery processed and nobody would retry, so finish what that delivery committed.
    const raced = await this.prior(eventId, institutionId);
    if (!raced) return false;
    await this.finish(raced);
    return true;
  }

  /** Row, audit and unlink in one transaction: a crash leaves all of it or none. */
  private async deprovision(institutionId: string, subject: string, eventId: string, now: Date, how: { reason: string; payload?: Record<string, unknown>; linkId?: string }): Promise<Done | undefined> {
    return this.d.db.transaction(async (tx) => {
      const txdb = inTx(tx);
      // The institution's admin lock comes before the link's row and the person's lock (T-2250).
      await lockInstitutionAdmins(tx, institutionId);
      const link = (await tx.query<{ party_id: string; linked_at: string | Date }>('select party_id, linked_at from org.staff_idp_link where institution_id = $1 and idp_subject = $2 and unlinked_at is null and ($3::uuid is null or id = $3::uuid) for update', [institutionId, subject, how.linkId ?? null])).rows[0];
      if (!link) return undefined;
      // The person's lock comes before their rows (T-1932).
      await lockStaffPerson(tx, link.party_id);
      const member = (await tx.query<{ role: string }>('select role from org.staff where party_id = $1 and institution_id = $2 and active for update', [link.party_id, institutionId])).rows[0];
      // Also for someone already removed: the grants still open for them here end.
      const removed = await this.d.team.deactivate(institutionId, link.party_id, now, tx);
      const adminNone = removed && member?.role === 'admin' && !(await otherActiveAdmins(tx, institutionId, link.party_id));
      await this.d.audit.record({ ...SYSTEM, action: 'institution.staff.deprovision', subject: link.party_id, reason: how.reason, payload: { institutionId, eventId, removed, adminNone, ...how.payload } }, now, txdb);
      if (adminNone) await this.d.audit.record({ ...SYSTEM, action: 'institution.admin.none', subject: institutionId, reason: `Directory event ${eventId} removed the last active admin`, payload: { institutionId, eventId } }, now, txdb);
      // The unlink clock must not precede the link's own (a check on the table): never earlier than linked_at.
      const at = new Date(Math.max(now.getTime(), new Date(link.linked_at).getTime()));
      await new StaffIdpLinks({ db: txdb, audit: new AuditService(txdb) }).unlink(institutionId, subject, SYSTEM, at);
      return { institutionId, partyId: link.party_id, eventId, adminNone };
    });
  }

  /** What an earlier pass of this event committed, if it did. */
  private async prior(eventId: string, institutionId: string): Promise<Done | undefined> {
    const r = await this.d.db.query<{ subject: string; payload: { adminNone?: boolean } }>(`select subject, payload from audit.entry where action = 'institution.staff.deprovision' and payload->>'eventId' = $1 and payload->>'institutionId' = $2`, [eventId, institutionId]);
    const row = r.rows[0];
    return row ? { institutionId, partyId: row.subject, eventId, adminNone: row.payload.adminNone === true } : undefined;
  }

  /**
   * After the commit: role, sessions, alert. Idempotent; a throw leaves the event unprocessed so the replay retries it. The check and the
   * role strip are two steps (the role lives in the identity repository, not in SQL): a hire between them is possible only in that
   * instant, and the new institution's grant (`InstitutionTeam.apply`) writes the role again. Skipped for a party who is active staff anywhere (a stale link must not reach their new job).
   * `issuedBefore` (the staff re-drive of an abandoned removal, T-1117) revokes the sessions opened before that instant AND every session,
   * whenever opened, whose roles carry an institution role (`org_staff`, `org_finance`, `org_admin`; a session keeps the roles it was issued with, so one opened after the removal while the
   * role strip kept failing still carries it); a later session without one (a member sign-in) survives. Nothing is revoked for a
   * party who is active staff anywhere. Returns the sessions revoked (0 when the marker says it already ran). */
  async finish(done: Done, opts: { issuedBefore?: Date | undefined } = {}): Promise<number> {
    // Runs to completion once: the write-once marker ends it, so a replay never revokes a session the person opened AFTER the removal.
    const kind = `deprovision_finished:${removalKey(done.institutionId, done.eventId)}`;
    if ((await getMarker(this.d.db, kind, done.partyId)) !== undefined) return 0;
    const active = await this.d.db.query('select 1 from org.staff where party_id = $1 and active', [done.partyId]);
    let revoked = 0;
    if (!active.rowCount) {
      await this.d.team.clearOrgRole(done.partyId);
      revoked = await this.endSessions(done.partyId, opts.issuedBefore);
    }
    if (done.adminNone && this.d.alertTo) {
      await this.d.notify.send({ channel: 'email', to: this.d.alertTo, template: 'institution.admin_none', locale: 'en', data: { institutionId: done.institutionId }, category: 'service' }, `deprovision:${done.eventId}:admin-none`);
    }
    await putMarker(this.d.db, { kind, subjectId: done.partyId, value: 'done' });
    return revoked;
  }

  /** Behind the account row lock, as an unlink ends them (`unlinkStaffSso`). */
  private async endSessions(partyId: string, issuedBefore: Date | undefined): Promise<number> {
    return this.d.sessions.withTransaction(async (tx) => {
      const user = await tx.findUser(partyId);
      if (user) await tx.lockUserByPhone(user.phone);
      if (!issuedBefore) return this.d.tokens.revokeAll(partyId, 'idp_deprovision', tx);
      const at = this.d.now().toISOString();
      let revoked = 0;
      for (const s of await tx.listSessions(partyId)) {
        if (s.revokedAt || (Date.parse(s.createdAt) >= issuedBefore.getTime() && !s.roles.some((r) => ORG_ROLES.has(r)))) continue;
        await tx.endSession(s.sessionId, 'idp_deprovision', at);
        revoked += 1;
      }
      return revoked;
    });
  }
}
