// A member's signed-in devices (T-1745, REQ-AUTH-007, REQ-AUTH-002): GET /me/devices lists them and DELETE /me/devices/{deviceId} signs one out,
// never the one that asks. Only sessions end: the device row and the passkeys registered on it stay, and the member may sign in there again.
//
// Lock order of a sign-out, that of `TokenService.signOut`: `identity.user_account` `for update`, the device's session rows, its device row, and
// the audit chain last. A session issue or refresh shares the account row first, so each commits either before the sessions are read here, and
// is ended with them, or after the sign-out: a refresh then finds its session ended, and a sign-in begins a new session.
//
// A step-up counts only with the access token of the session that made it, so the step-ups of the device end with its sessions.
import { DomainError } from '@zuz/domain';
import type { AuditService } from '../audit/service.ts';
import { sha256Url } from '../crypto/hash.ts';
import type { Database, SqlClient } from '../db.ts';
import { noContent, ok, requirePrincipal, route, type Handler, type Principal } from '../http.ts';
import type { IdentityRepository, SessionFamily } from './repository.ts';
import { requireStepUp, type StepUpService } from './step-up.ts';
import type { TokenService } from './tokens.ts';

export interface MemberDeviceView {
  /** What the path of the sign-out takes, percent-encoded (`pathId`). Chosen by the device: untrusted text. */
  deviceId: string;
  /** The name typed with the newest passkey registered on the device: untrusted text. */
  name?: string;
  firstSeenAt: string;
  /** The last sign-in there, or the last passkey registered there; a refresh does not change it. */
  lastSeenAt: string;
  /** The device that asks. */
  current: boolean;
}

/**
 * The device's id as the list gives it and the path takes it. A URL drops a segment that is only `.` or `..`, percent-encoded too, so those two
 * are given as `%2E` and `%2E%2E`; every other id is given as it is.
 */
const pathId = (deviceId: string): string => (deviceId === '.' || deviceId === '..' ? deviceId.replaceAll('.', '%2E') : deviceId);

/** Not ended, and its refresh time has not passed. */
const isLive = (s: SessionFamily, now: Date): boolean => !s.revokedAt && Date.parse(s.refreshExpiresAt) > now.getTime();

const inTx = (tx: SqlClient): Database => ({ query: tx.query.bind(tx), transaction: async (fn) => fn(tx) });

export class MemberDevices {
  private readonly identity: IdentityRepository;
  private readonly tokens: TokenService;
  private readonly audit: AuditService;
  constructor(deps: { identity: IdentityRepository; tokens: TokenService; audit: AuditService }) {
    this.identity = deps.identity;
    this.tokens = deps.tokens;
    this.audit = deps.audit;
  }

  /** The devices with a live session, the last seen first. */
  async list(p: Principal, now: Date): Promise<MemberDeviceView[]> {
    const sessions = await this.identity.listSessions(p.partyId);
    const asks = sessions.find((s) => s.sessionId === p.sessionId)?.deviceId;
    const live = new Set(sessions.filter((s) => isLive(s, now)).map((s) => s.deviceId));
    const newestLast = [...(await this.identity.listPasskeys(p.partyId))].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const names = new Map(newestLast.map((k) => [k.deviceId, k.deviceName]));
    const devices = (await this.identity.listDevices(p.partyId)).filter((d) => live.has(d.deviceId));
    return devices
      .sort((a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt))
      .map((d) => {
        const name = names.get(d.deviceId);
        return { deviceId: pathId(d.deviceId), ...(name ? { name } : {}), firstSeenAt: d.firstSeenAt, lastSeenAt: d.lastSeenAt, current: d.deviceId === asks };
      });
  }

  /**
   * The caller has checked the step-up. One transaction: every session of the caller on the device, the push token of the caller's own row for
   * it, and the audit row. The account and the caller's session are read under the account lock, so a sign-out, a recovery or a closure that
   * committed first refuses this one. The device that asks is the one of the stored session, whose text is the text the list answers.
   */
  async signOut(p: Principal, id: string, now: Date): Promise<void> {
    const { partyId } = p;
    await this.identity.withTransaction(async (tx, sql) => {
      const found = await tx.findUser(partyId);
      const user = found && (await tx.lockUserByPhone(found.phone));
      const sessions = await tx.listSessions(partyId);
      const own = sessions.find((s) => s.sessionId === p.sessionId && !s.revokedAt);
      if (!user || user.partyId !== partyId || user.status === 'closed' || !own) throw new DomainError('UNAUTHENTICATED', 'Session ended');
      if (id === pathId(own.deviceId)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'Use Sign out for this device');
      // Compared here and never sent to the database: the path is any text at all.
      const named = new Set(sessions.filter((s) => isLive(s, now) && pathId(s.deviceId) === id).map((s) => s.deviceId));
      if (named.size === 0) throw new DomainError('NOT_FOUND', 'Device not found');
      let ended = 0;
      for (const deviceId of named) ended += await this.tokens.revokeDevice(partyId, deviceId, 'device_signed_out', tx);
      for (const d of await tx.listDevices(partyId)) if (named.has(d.deviceId) && d.pushToken) await tx.clearPushTokenIf(partyId, d.deviceId, d.pushToken);
      // The device chose its id, so the row that is kept for good carries a hash of it. In memory there is no client to join: the row is then
      // written on its own, and a failure still undoes the sign-out.
      await this.audit.record({ actorId: partyId, actorRole: 'member', action: 'member.device.sign_out', subject: partyId, reason: 'Signed a device out', payload: { device: sha256Url(id).slice(0, 22), sessions: ended } }, now, sql && inTx(sql));
    });
  }
}

export function memberDeviceHandlers(service: MemberDevices, stepUp: StepUpService): Record<string, Handler> {
  return {
    listMyDevices: route(async (req) => ok({ items: await service.list(requirePrincipal(req), req.now) })),
    removeMyDevice: route(async (req) => {
      const p = requirePrincipal(req);
      await requireStepUp(stepUp, req);
      await service.signOut(p, req.params['deviceId'] ?? '', req.now);
      return noContent();
    }),
  };
}
