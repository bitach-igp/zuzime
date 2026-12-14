// T-1537: the read also answers while the flag is off when (and only when) a live authorization exists (enabled: false, a minimal agreement summary), so the member can see and withdraw it.
// T-1525 (ADR-019 decision 5, owner decision F8): GET/POST /per-diem/{id}/fee-authorization and POST .../revoke over T-1524's service.
// Read and grant: bearer, then the flag (FEATURE_OFF before a step-up or a body is asked for), then for the grant the Idempotency-Key, the step-up
// and the body. Revoke reads NO flag (a member can always withdraw), needs the Idempotency-Key and no step-up, and takes its party from the
// session and its reason from the code ('member'), never from the request: a body is not read at all. The address and device id are captured on
// the grant and never returned; neither are the signer, holder or institution. No vendor is called.
import { DomainError, toWire } from '@zuz/domain';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import { clientIp } from '../client-ip.ts';
import { created, ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import type { FeatureFlags } from './capabilities.ts';
import { FEE_FLAG, type FeeAuthorization, type FeeAuthorizationService } from './fee-authorization.ts';

/** The member-facing shape: no signer, holder, institution, address or device. */
const memberView = (a: FeeAuthorization) => ({
  id: a.id,
  agreementVersion: a.agreementVersion,
  fee: toWire(a.fee),
  grantedAt: a.grantedAt,
  ...(a.revokedAt ? { revokedAt: a.revokedAt } : {}),
  ...(a.revocationReason ? { revocationReason: a.revocationReason } : {}),
});

const GRANT_KEYS = new Set(['agreementVersion', 'agreementHash', 'locale']);
function grantBody(raw: unknown): { agreementVersion: number; agreementHash: string; locale: 'en' | 'he' } {
  const b = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  if (!b || Object.keys(b).some((k) => !GRANT_KEYS.has(k))) throw new DomainError('VALIDATION_FAILED', 'agreementVersion, agreementHash and locale are required');
  const { agreementVersion, agreementHash, locale } = b;
  if (typeof agreementVersion !== 'number' || !Number.isInteger(agreementVersion) || agreementVersion < 1) throw new DomainError('VALIDATION_FAILED', 'agreementVersion must be a positive integer');
  if (typeof agreementHash !== 'string' || !/^[0-9a-f]{64}$/.test(agreementHash)) throw new DomainError('VALIDATION_FAILED', 'agreementHash must be 64 lowercase hex characters');
  if (locale !== 'en' && locale !== 'he') throw new DomainError('VALIDATION_FAILED', 'locale must be en or he');
  return { agreementVersion, agreementHash, locale };
}

export function feeAuthorizationHandlers(d: { service: FeeAuthorizationService; flags: FeatureFlags; stepUp: StepUpService }): Record<string, Handler> {
  const requireOn = async (partyId: string): Promise<void> => {
    if (!(await d.flags.isOn(FEE_FLAG, { partyId }))) throw new DomainError('FEATURE_OFF', 'Fee authorization is not available');
  };
  return {
    getFeeAuthorization: route(async (req) => {
      const p = requirePrincipal(req);
      // The enrolment check comes first (its NOT_FOUND), so the flag never reveals anything about another member's enrolment.
      const enrolmentId = req.params['id'] ?? '';
      const liveOff = await d.service.liveForMember(enrolmentId, p.partyId, req.now);
      if (!(await d.flags.isOn(FEE_FLAG, { partyId: p.partyId }))) {
        // Off: readable only while the member holds a live authorization (to see and withdraw it); nothing live, or no agreement in force, is FEATURE_OFF.
        if (!liveOff) throw new DomainError('FEATURE_OFF', 'Fee authorization is not available');
        const a = await d.service.agreementInForce(req.now); // exists: `live` requires the version in force
        return ok<object>({ enabled: false, agreement: { version: a.version, title: a.title, fee: toWire(a.fee) }, live: memberView(liveOff) });
      }
      const r = await d.service.forMember(enrolmentId, p.partyId, req.now);
      return ok<object>({
        enabled: true,
        agreement: { ...r.agreement, fee: toWire(r.agreement.fee) },
        live: r.live ? memberView(r.live) : null,
      });
    }),
    grantFeeAuthorization: route(async (req) => {
      const p = requirePrincipal(req);
      await requireOn(p.partyId);
      const idempotencyKey = requireIdempotencyKey(req);
      await requireStepUp(d.stepUp, req);
      const b = grantBody(req.body);
      const r = await d.service.grant({ enrolmentId: req.params['id'] ?? '', partyId: p.partyId, ...b, ip: clientIp(req), deviceId: p.deviceId, idempotencyKey }, req.now);
      return r.replayed ? ok(memberView(r.authorization)) : created(memberView(r.authorization));
    }),
    revokeFeeAuthorization: route(async (req) => {
      const p = requirePrincipal(req);
      const idempotencyKey = requireIdempotencyKey(req);
      // No flag and no step-up: withdrawing consent can never move money. The reason and the party are fixed here; nothing in the request names them.
      const r = await d.service.revoke({ enrolmentId: req.params['id'] ?? '', partyId: p.partyId, ip: clientIp(req), reason: 'member', idempotencyKey }, req.now);
      return ok(memberView(r.authorization));
    }),
  };
}
