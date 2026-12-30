// /per-diem routes (T-1222, REQ-CRD-004, REQ-CRD-005): a member lists their per-diem accounts, reads their per-diem card's status and freezes or
// unfreezes it, over PerDiemCardService (T-1221), behind `wallet.perDiem`. Freeze needs no step-up; unfreeze needs one younger than 5 minutes
// (REQ-AUTH-006) and is refused in a recovery hold (T-2122). Not consent-gated: freezing and unfreezing move no money. The flag is checked first on every route, so FEATURE_OFF answers
// before a missing step-up. Answers carry no vendor id, no card ref and no balance.
// T-2280: `perDiemCardDetailsToken` always needs a step-up and is refused in a recovery hold: with the number and code a card can be spent.
// One member may ask `DETAILS_PER_MINUTE` times a minute, over all their cards.
// T-1960: the refusal of the list says whether the member sent from a per-diem lately, so that switching per-diem off makes no repeat silent.
// T-2048: the list names the other enrolments the member sent from lately, so that the sends of one that has ended are still read.
import { DomainError } from '@zuz/domain';
import type { CeremonyRateLimiter } from '../auth/rate-limit.ts';
import { assertNotRestricted } from '../auth/recovery.ts';
import { requireStepUp, type StepUpService } from '../auth/step-up.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { SqlClient } from '../db.ts';
import { ok, requireIdempotencyKey, requirePrincipal, route, type Handler } from '../http.ts';
import { PER_DIEM_FLAG, perDiemAccountOf } from '../wallet/member-accounts.ts';
import type { PerDiemCardService } from './per-diem-card.ts';

/** T-1960: how long a per-diem send is recent; the app's `RECENT_SEND_WINDOW_MS`. */
export const RECENT_SEND_MS = 24 * 60 * 60 * 1000;

const DETAILS_PER_MINUTE = 5;
const DETAILS_RATE_CONTEXT = 'ops.per_diem_card.details_rate';

export interface PerDiemCardHandlerDeps {
  db: SqlClient;
  flags: FeatureFlags;
  service: PerDiemCardService;
  stepUp: StepUpService;
  /** The shared one-minute counter; the limit of this use is passed with each call. */
  detailsRate: Pick<CeremonyRateLimiter, 'checkKey'>;
  /** The ops.external_ref provider name of the per-diem account binding; `undefined` while none is bound. */
  accountProvider: string | undefined;
  /** How an issued card is found (the service's `cardOf`). */
  cardOf: (enrolmentId: string) => Promise<string | undefined>;
}

export function perDiemCardHandlers(d: PerDiemCardHandlerDeps): Record<string, Handler> {
  const requireOn = async (): Promise<void> => {
    if (!(await d.flags.isOn(PER_DIEM_FLAG))) throw new DomainError('FEATURE_OFF', 'Per-diem cards are not enabled');
  };
  /** The list's refusal. In any state of a send; with no answer from the database the member is left out, and the app takes that as not checked. */
  const listOff = async (partyId: string, now: Date, detail: string): Promise<DomainError> => {
    const recent = await d.db
      .query('select 1 from ops.per_diem_send where from_party_id = $1 and created_at >= $2 limit 1', [partyId, new Date(now.getTime() - RECENT_SEND_MS)])
      .then((r) => r.rows.length > 0, () => undefined);
    return new DomainError('FEATURE_OFF', detail, recent === undefined ? {} : { recentPerDiemSends: recent });
  };
  /** T-2048: the caller's enrolments left out of `items`, one that has ended included, that recorded a send of theirs lately. */
  const sentFromElsewhere = async (partyId: string, now: Date, listed: ReadonlySet<string>) =>
    (
      await d.db.query<{ id: string; name: string }>(
        `select m.id, i.name from org.member m join org.institution i on i.id = m.institution_id
          where m.member_party_id = $1
            and exists (select 1 from ops.per_diem_send s where s.from_party_id = $1 and s.sender_enrolment_id = m.id and s.created_at >= $2)
          order by i.name, m.id`,
        [partyId, new Date(now.getTime() - RECENT_SEND_MS)],
      )
    ).rows
      .filter((r) => !listed.has(r.id))
      .map((r) => ({ enrolmentId: r.id, institutionName: r.name }));
  return {
    listMyPerDiems: route(async (req) => {
      const p = requirePrincipal(req);
      if (!(await d.flags.isOn(PER_DIEM_FLAG))) throw await listOff(p.partyId, req.now, 'Per-diem cards are not enabled');
      if (!d.accountProvider) throw await listOff(p.partyId, req.now, 'Per-diem accounts are not enabled');
      const rows = (
        await d.db.query<{ id: string; institution_id: string; name: string }>(
          `select m.id, m.institution_id, i.name from org.member m join org.institution i on i.id = m.institution_id
            where m.member_party_id = $1 and m.status in ('verified', 'active') order by i.name, m.id`,
          [p.partyId],
        )
      ).rows;
      const items = [];
      for (const r of rows) {
        if (!(await perDiemAccountOf(d.db, r.id, d.accountProvider))) continue;
        items.push({ enrolmentId: r.id, institutionId: r.institution_id, institutionName: r.name, hasCard: (await d.cardOf(r.id)) !== undefined });
      }
      return ok({ items, alsoSentFrom: await sentFromElsewhere(p.partyId, req.now, new Set(items.map((i) => i.enrolmentId))) });
    }),
    getPerDiemCard: route(async (req) => {
      const p = requirePrincipal(req);
      await requireOn();
      return ok(await d.service.card(p.partyId, req.params['id'] ?? ''));
    }),
    perDiemCardDetailsToken: route(async (req) => {
      const p = requirePrincipal(req);
      await requireOn();
      await requireStepUp(d.stepUp, req);
      assertNotRestricted(p, 'card_details', req.now);
      await d.detailsRate.checkKey(p.partyId, DETAILS_RATE_CONTEXT, req.now, 'Too many requests; try again in a minute', undefined, DETAILS_PER_MINUTE);
      return ok(await d.service.detailsToken(p.partyId, req.params['id'] ?? '', req.now));
    }),
    setPerDiemCardStatus: route(async (req) => {
      const p = requirePrincipal(req);
      await requireOn();
      const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as { status?: unknown }) : {};
      if (b.status !== 'frozen' && b.status !== 'active') throw new DomainError('VALIDATION_FAILED', 'status must be frozen or active');
      const key = requireIdempotencyKey(req);
      const id = req.params['id'] ?? '';
      if (b.status === 'frozen') return ok(await d.service.freeze(p.partyId, id, key, req.now));
      // Unfreezing lets spending resume: it needs a fresh step-up. Freezing never does.
      await requireStepUp(d.stepUp, req);
      assertNotRestricted(p, 'card_unfreeze', req.now);
      return ok(await d.service.unfreeze(p.partyId, id, key, req.now));
    }),
  };
}
