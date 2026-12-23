// A member's own passkeys (T-1744, REQ-AUTH-006, REQ-AUTH-002): GET /me/passkeys lists them and DELETE /me/passkeys/{credentialId} removes one,
// never the last. The list and the path name a passkey by its hint only; the id, the public key and the counter never leave the server.
//
// Lock order of a removal, that of closure.ts: `identity.user_account` `for update`, the member's passkey rows (both in `removePasskey`), then
// the session rows, the step-up rows of the member's other sessions, the row of the passkey's device, and the audit chain last. A sign-out, a
// recovery, a closure and an erasure take the account row `for update` first too; a session issue or refresh, adding a passkey and linking
// Apple or Google share it first. So does a step-up (T-2009): it then takes one passkey row, its own step-up row, and last the expired step-up
// rows nobody holds. The counter write of a sign-in locks one passkey row and nothing after it: behind a removal it finds no row, and the
// ceremony is refused.
import { DomainError } from '@zuz/domain';
import { credentialIdHint } from '../admin/staff-passkeys.ts';
import type { AuditService } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { noContent, ok, requirePrincipal, route, type Handler, type Principal } from '../http.ts';
import type { IdentityRepository, PasskeyRemoval } from './repository.ts';
import { requireStepUp, type StepUpService } from './step-up.ts';

export interface MemberPasskeyView {
  /** The last 6 characters of the credential id: enough to tell two apart, never enough to use. */
  credentialIdHint: string;
  /** Typed by the member: untrusted text. */
  deviceName?: string;
  createdAt: string;
  lastUsedAt?: string;
  /** Registered on the device that asks. */
  currentDevice: boolean;
}

const REFUSALS: Record<Exclude<PasskeyRemoval['outcome'], 'removed'>, () => DomainError> = {
  not_found: () => new DomainError('NOT_FOUND', 'Passkey not found'),
  ambiguous: () => new DomainError('IDEMPOTENCY_CONFLICT', 'Two of your passkeys end with the same characters, so this one cannot be picked out here', { reason: 'ambiguous_hint' }),
  last: () => new DomainError('IDEMPOTENCY_CONFLICT', 'Add another passkey before removing this one'),
};

const inTx = (tx: SqlClient): Database => ({ query: tx.query.bind(tx), transaction: async (fn) => fn(tx) });

export class MemberPasskeys {
  private readonly identity: IdentityRepository;
  private readonly audit: AuditService;
  constructor(deps: { identity: IdentityRepository; audit: AuditService }) {
    this.identity = deps.identity;
    this.audit = deps.audit;
  }

  /** Newest first. */
  async list(p: Principal): Promise<MemberPasskeyView[]> {
    const own = [...(await this.identity.listPasskeys(p.partyId))].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    return own.map((k) => ({
      credentialIdHint: credentialIdHint(k.credentialId),
      ...(k.deviceName ? { deviceName: k.deviceName } : {}),
      createdAt: k.createdAt,
      ...(k.lastUsedAt ? { lastUsedAt: k.lastUsedAt } : {}),
      currentDevice: k.deviceId === p.deviceId,
    }));
  }

  /**
   * The caller has checked the step-up. One transaction: the passkey, the sessions of the device it was registered on but the caller's own,
   * the step-ups of all the member's other sessions, that device's push token unless the caller is on it, and the audit row. The account and
   * the caller's session are read under the account lock, so a sign-out, a recovery or a closure that committed first refuses the removal.
   */
  async remove(p: Principal, hint: string, now: Date): Promise<void> {
    const { partyId, sessionId } = p;
    await this.identity.withTransaction(async (tx, sql) => {
      const removal = await tx.removePasskey(partyId, hint);
      const [user, session] = [await tx.findUser(partyId), await tx.findSession(sessionId)];
      if (!user || user.status === 'closed' || !session || session.revokedAt) throw new DomainError('UNAUTHENTICATED', 'Session ended');
      if (removal.outcome !== 'removed') throw REFUSALS[removal.outcome]();
      const { deviceId } = removal.passkey;
      for (const s of await tx.listSessions(partyId)) {
        if (s.deviceId === deviceId && s.sessionId !== sessionId && !s.revokedAt) await tx.revokeSession(s.sessionId, 'passkey_removed', now.toISOString());
      }
      await tx.deleteOtherStepUps(partyId, sessionId, now.toISOString());
      if (deviceId !== p.deviceId) {
        const pushToken = (await tx.listDevices(partyId)).find((d) => d.deviceId === deviceId)?.pushToken;
        if (pushToken) await tx.clearPushTokenIf(partyId, deviceId, pushToken);
      }
      // In memory there is no client to join: the row is then written on its own, and a failure still undoes the removal.
      await this.audit.record({ actorId: partyId, actorRole: 'member', action: 'member.passkey.remove', subject: partyId, reason: 'Removed a passkey', payload: { credentialIdHint: hint } }, now, sql && inTx(sql));
    });
  }
}

export function memberPasskeyHandlers(service: MemberPasskeys, stepUp: StepUpService): Record<string, Handler> {
  return {
    listMyPasskeys: route(async (req) => ok({ items: await service.list(requirePrincipal(req)) })),
    removeMyPasskey: route(async (req) => {
      const p = requirePrincipal(req);
      await requireStepUp(stepUp, req);
      await service.remove(p, req.params['credentialId'] ?? '', req.now);
      return noContent();
    }),
  };
}
