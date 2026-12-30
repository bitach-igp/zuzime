// PerDiemCardService (T-1221, REQ-CRD-004, REQ-CRD-005, ADR-019 consequence (c)): a member reads, freezes and unfreezes their OWN per-diem
// card through the MemberCardPort (T-1165), behind `wallet.perDiem`. Freeze is the only spend control (O3 option (ii)): the public surface is
// exactly `card`, `freeze`, `unfreeze` and `detailsToken`; there is no limit, merchant block or category block. Service only: no route (T-1222), no binding
// (T-1192). Issuing a card is T-1147: until a card is issued nobody has a card ref and every call answers NOT_FOUND.
//
// Guard, in order, each before any port call: the flag and a port that passes `isMemberCardPort` (else FEATURE_OFF); the client key's length
// (422); the caller is the enrolment's member and the row is `verified` or `active`, and a card exists (else ONE NOT_FOUND "Card not found",
// so nothing leaks about who holds a card). The step-up for unfreeze is the route's. After an answer: one audit row and ONE security notice
// (keyed `{portKey}:notify`, so a replay sends nothing new); a failed or missing notice never fails or undoes the action. Nothing here logs,
// and no answer, error, audit payload or notice holds the card ref, a card number, a name or an email; the phone is only the notice's `to`.
//
// `detailsToken` (T-2280, REQ-CRD-002) passes on the bank partner's short-lived token for its own card component, for an active or frozen card; the
// token is the bank contact's, so the card must be held by the contact stored when the enrolment's account was opened, else the one NOT_FOUND. An ended card is 422, as `cardDetailsToken` answers. The audit row says who asked and for which enrolment, never the token. No notice: nothing changed.
import { createHash } from 'node:crypto';
import { DomainError, guarded, stdoutMetrics, type Metrics } from '@zuz/domain';
import { isMemberCardDetailsPort, isMemberCardPort, MEMBER_CARD_DOMAIN_CODE, MemberCardError, type MemberCardDetailsToken, type MemberCardErrorCode, type MemberCardPort, type MemberCardResult, type MemberCardStatus, type NotifyPort } from '@zuz/ports';
import type { AuditService } from '../audit/service.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { SqlClient } from '../db.ts';
import { memberLanguageWithin } from '../notify/language.ts';
import { refOf } from '../ops/external-ref.ts';

import { PER_DIEM_FLAG, PERDIEM_OWNER_REF } from '../wallet/member-accounts.ts';
export const PERDIEM_CARD_REF = 'perdiem_card';
export const NOTICE_FROZEN = 'card.perdiem.frozen';
export const NOTICE_UNFROZEN = 'card.perdiem.unfrozen';

export interface PerDiemCardServiceDeps {
  db: SqlClient;
  flags: FeatureFlags;
  /** The card binding, checked with `isMemberCardPort`; `undefined` while none is bound. */
  port: MemberCardPort | undefined;
  /** The ops.external_ref provider name of the card binding. */
  provider: string;
  /** How an issued card is found. T-1147 may replace the default (`perDiemCardReader`) without changing the service. */
  cardOf: (enrolmentId: string) => Promise<string | undefined>;
  identity: Pick<IdentityRepository, 'findUser'>;
  notify: Pick<NotifyPort, 'send'>;
  audit: AuditService;
  /** A failed notice is counted here (`providerError('notify')`), never logged. */
  metrics?: Metrics;
}

/** The default `cardOf`: one current card per enrolment in `ops.external_ref` (`perdiem_card`). */
export function perDiemCardReader(db: SqlClient, provider: string): (enrolmentId: string) => Promise<string | undefined> {
  return (enrolmentId) => refOf(db, PERDIEM_CARD_REF, enrolmentId, provider);
}

export interface PerDiemCardView {
  status: MemberCardStatus;
}

const NOT_FOUND = 'Card not found';

/** The port's key: `pdc:` + hex SHA-256 of `{enrolmentId}:{clientKey}` (68 characters). */
export const portKeyOf = (enrolmentId: string, clientKey: string): string => `pdc:${createHash('sha256').update(`${enrolmentId}:${clientKey}`).digest('hex')}`;

export class PerDiemCardService {
  private readonly d: PerDiemCardServiceDeps;
  private readonly metrics: Metrics;
  constructor(deps: PerDiemCardServiceDeps) {
    this.d = deps;
    this.metrics = guarded(deps.metrics ?? stdoutMetrics);
  }

  async card(partyId: string, enrolmentId: string): Promise<PerDiemCardView> {
    const port = await guard(this.d);
    const ref = await ownCard(this.d, partyId, enrolmentId);
    return view(await call(() => port.cardStatus(ref)));
  }

  async detailsToken(partyId: string, enrolmentId: string, now: Date): Promise<MemberCardDetailsToken> {
    const port: unknown = await guard(this.d);
    if (!isMemberCardDetailsPort(port)) throw new DomainError('FEATURE_OFF', 'Per-diem card details are not enabled');
    const ref = await ownCard(this.d, partyId, enrolmentId);
    const owner = await refOf(this.d.db, PERDIEM_OWNER_REF, enrolmentId, this.d.provider);
    if (!owner) throw new DomainError('NOT_FOUND', NOT_FOUND);
    const t = await call(async () => {
      try {
        return await port.detailsToken(ref, owner);
      } catch (e) {
        if (e instanceof MemberCardError && e.code === 'ILLEGAL_TRANSITION') throw new DomainError('VALIDATION_FAILED', 'Card is closed');
        throw e;
      }
    });
    await this.d.audit.record({ actorId: partyId, actorRole: 'member', action: 'card.perdiem.details', subject: enrolmentId, reason: 'member asked to see their per-diem card (REQ-CRD-002)', payload: { enrolmentId } }, now);
    return { token: t.token, expiresAt: t.expiresAt };
  }

  async freeze(partyId: string, enrolmentId: string, clientKey: string, now: Date): Promise<PerDiemCardView> {
    return act(this.d, this.metrics, 'freeze', partyId, enrolmentId, clientKey, now);
  }

  async unfreeze(partyId: string, enrolmentId: string, clientKey: string, now: Date): Promise<PerDiemCardView> {
    return act(this.d, this.metrics, 'unfreeze', partyId, enrolmentId, clientKey, now);
  }
}

async function act(d: PerDiemCardServiceDeps, metrics: Metrics, action: 'freeze' | 'unfreeze', partyId: string, enrolmentId: string, clientKey: string, now: Date): Promise<PerDiemCardView> {
  const port = await guard(d);
  if (typeof clientKey !== 'string' || clientKey.length < 8 || clientKey.length > 128) throw new DomainError('VALIDATION_FAILED', 'The idempotency key must be 8 to 128 characters');
  const ref = await ownCard(d, partyId, enrolmentId);
  const key = portKeyOf(enrolmentId, clientKey);
  const answer = view(await call(() => (action === 'freeze' ? port.freezeCard(ref, key) : port.unfreezeCard(ref, key))));

  await d.audit.record(
    { actorId: partyId, actorRole: 'member', action: `card.perdiem.${action}`, subject: enrolmentId, reason: `member ${action === 'freeze' ? 'froze' : 'unfroze'} their per-diem card (REQ-CRD-005)`, payload: { enrolmentId, status: answer.status } },
    now,
  );
  await notice(d, metrics, partyId, action === 'freeze' ? NOTICE_FROZEN : NOTICE_UNFROZEN, key);
  return answer;
}

/** One security notice per answered action; any failure is counted and swallowed. */
async function notice(d: PerDiemCardServiceDeps, metrics: Metrics, partyId: string, template: string, portKey: string): Promise<void> {
  try {
    const phone = (await d.identity.findUser(partyId))?.phone;
    if (!phone) throw new Error('no phone');
    const locale = await memberLanguageWithin(d.db, partyId);
    await d.notify.send({ channel: 'sms', to: phone, template, locale, data: {}, category: 'security' }, `${portKey}:notify`);
  } catch {
    metrics.providerError('notify');
  }
}

async function guard(d: PerDiemCardServiceDeps): Promise<MemberCardPort> {
  const port: unknown = d.port;
  if (!(await d.flags.isOn(PER_DIEM_FLAG)) || !isMemberCardPort(port)) throw new DomainError('FEATURE_OFF', 'Per-diem cards are not enabled');
  return port;
}

/** The card ref of the enrolment when the caller is its member; every miss is the same NOT_FOUND. */
async function ownCard(d: PerDiemCardServiceDeps, partyId: string, enrolmentId: string): Promise<string> {
  const r = await d.db.query<{ member_party_id: string | null; status: string }>('select member_party_id, status from org.member where id = $1', [enrolmentId]);
  const m = r.rows[0];
  if (!m || m.member_party_id !== partyId || (m.status !== 'verified' && m.status !== 'active')) throw new DomainError('NOT_FOUND', NOT_FOUND);
  const ref = await d.cardOf(enrolmentId);
  if (!ref) throw new DomainError('NOT_FOUND', NOT_FOUND);
  return ref;
}

const view = (r: MemberCardResult): PerDiemCardView => ({ status: r.status });

const FIXED: Readonly<Record<MemberCardErrorCode, string>> = {
  UNKNOWN_CARD: NOT_FOUND,
  ILLEGAL_TRANSITION: 'A closed, lost or stolen card cannot be frozen or unfrozen',
  IDEMPOTENCY_CONFLICT: 'This request key was already used for a different action',
  VALIDATION_FAILED: 'The request was not accepted',
  PROVIDER_UNAVAILABLE: 'Cards are unavailable right now. Please try again later.',
};

/** Runs a port call and maps its refusals with `MEMBER_CARD_DOMAIN_CODE` and fixed text (never the vendor's words, a ref or a key). */
async function call<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof MemberCardError) throw new DomainError(MEMBER_CARD_DOMAIN_CODE[e.code], FIXED[e.code]);
    throw e;
  }
}
