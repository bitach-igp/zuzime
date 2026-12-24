// The five per-diem send operations (T-1735, REQ-PAY-001, REQ-PAY-005, REQ-AUTH-003, REQ-AUTH-006) over PerDiemSendService. `{id}` is the
// caller's own enrolment, so the account the money leaves is named in the address. The rail is the operation's and nothing else's: POST /transfers
// never looks at a per-diem.
//
// THE ORDER OF A START: bearer, the key's shape, a send already under the key (a replay, which only reads and so is asked for nothing more); then,
// for a key with no send, the order of createTransfer: step-up, recovery hold, flags and binding, the service. The consent gate wraps the handler
// and answers before all of it. Cancel is behind no flag, and closing a key needs only the bearer: neither moves money.
//
// The service's `SendView` carries the recipient's party id (T-1960) and no other party, enrolment, leg or workflow id; the answer is still built field by field.
import { DomainError, toWire } from '@zuz/domain';
import { isMemberAccountPort } from '@zuz/ports';
import { assertNotRestricted } from '../auth/recovery.ts';
import type { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { SqlClient } from '../db.ts';
import { created, ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import { PER_DIEM_FLAG, PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { MOVE_FLAG } from './per-diem-move.ts';
import type { PerDiemSendService, SendView } from './per-diem-send.ts';

/** New closed-key markers one member may write in a minute. */
const CLOSES_PER_MINUTE = 10;
const CLOSE_RATE_CONTEXT = 'ops.per_diem_send.close_rate';

export interface PerDiemSendHandlerDeps {
  db: SqlClient;
  flags: FeatureFlags;
  /** The `member-account` binding, checked with `isMemberAccountPort`. */
  port: unknown;
  service: Pick<PerDiemSendService, 'replay' | 'start' | 'list' | 'get' | 'cancel' | 'keyState' | 'close'>;
  stepUp: StepUpService;
  /** The shared one-minute counter; the limit of this use is passed with each call. */
  closeRate: Pick<CeremonyRateLimiter, 'checkKey'>;
}

const wire = (s: SendView) => ({
  id: s.id,
  toPartyId: s.toPartyId,
  state: s.state,
  amount: toWire(s.amount),
  createdAt: s.createdAt.toISOString(),
  ...(s.recipientName !== undefined ? { recipientName: s.recipientName } : {}),
  ...(s.holdReleasesAt ? { holdReleasesAt: s.holdReleasesAt.toISOString() } : {}),
  ...(s.reserved !== undefined ? { reserved: s.reserved } : {}),
  ...(s.failureCode !== undefined ? { failureCode: s.failureCode } : {}),
  ...(s.note !== undefined ? { untrusted: { note: s.note } } : {}),
});

export function perDiemSendHandlers(d: PerDiemSendHandlerDeps): Record<'createPerDiemSend' | 'listPerDiemSends' | 'getPerDiemSend' | 'cancelPerDiemSend' | 'closePerDiemSendKey', Handler> {
  const readsOn = async (): Promise<void> => {
    if (!(await d.flags.isOn(PER_DIEM_FLAG))) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled');
  };
  /** A stored account reference on any enrolment of the caller, whatever its status. */
  const everHeld = async (partyId: string): Promise<boolean> =>
    (await d.db.query('select 1 from org.member m join ops.external_ref r on r.entity_type = $2 and r.entity_id = m.id where m.member_party_id = $1 limit 1', [partyId, PERDIEM_ACCOUNT_REF])).rows.length > 0;

  return {
    createPerDiemSend: route(async (req) => {
      const p = requirePrincipal(req);
      const key = requireIdempotencyKey(req);
      const enrolmentId = req.params['id'] ?? '';
      const replayed = await d.service.replay(p.partyId, enrolmentId, req.body, key);
      if (replayed) return created(wire(replayed));
      await requireStepUp(d.stepUp, req);
      assertNotRestricted(p, 'p2p_send', req.now);
      if (!(await d.flags.isOn(MOVE_FLAG)) || !(await d.flags.isOn(PER_DIEM_FLAG)) || !isMemberAccountPort(d.port)) throw new DomainError('FEATURE_OFF', 'Per-diem sends are not available');
      return created(wire(await d.service.start(p.partyId, enrolmentId, req.body, key, req.now)));
    }),
    listPerDiemSends: route(async (req) => {
      const p = requirePrincipal(req);
      await readsOn();
      const items = (await d.service.list(p.partyId, req.params['id'] ?? '')).map(wire);
      // The clock that stamps `createdAt`, so that a reader never needs its own (T-2049).
      return ok({ items, serverTime: req.now.toISOString() });
    }),
    getPerDiemSend: route(async (req) => {
      const p = requirePrincipal(req);
      await readsOn();
      return ok(wire(await d.service.get(p.partyId, req.params['id'] ?? '', req.params['sendId'] ?? '')));
    }),
    cancelPerDiemSend: route(async (req) => {
      const p = requirePrincipal(req);
      requireIdempotencyKey(req);
      const sendId = req.params['sendId'] ?? '';
      // `cancel` takes no enrolment: the read is what holds the send to the enrolment in the path, with the one 404.
      await d.service.get(p.partyId, req.params['id'] ?? '', sendId);
      return ok(wire(await d.service.cancel(p.partyId, sendId, req.now)));
    }),
    closePerDiemSendKey: route(async (req) => {
      const p = requirePrincipal(req);
      const key = requireIdempotencyKey(req);
      const found = (send: SendView) => ok({ closed: false, send: wire(send) });
      const state = await d.service.keyState(p.partyId, key);
      if (typeof state === 'object') return found(state);
      if (!(await everHeld(p.partyId))) throw new DomainError('FEATURE_OFF', 'Per-diem sends are not available');
      if (state === 'closed') return ok({ closed: true });
      await d.closeRate.checkKey(p.partyId, CLOSE_RATE_CONTEXT, req.now, 'Too many requests; try again in a minute', undefined, CLOSES_PER_MINUTE);
      const send = await d.service.close(p.partyId, key);
      return send ? found(send) : ok({ closed: true });
    }),
  };
}
