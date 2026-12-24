// Customer search and the Customer 360 read model (T-0907, ADR-013). The console never reads the
// database; it reads this. Identity lives in the identity repository, everything else in Postgres.
// The model carries no PAN and no full phone: the phone leaves this module as its last four digits.
// Reads only; nothing here provisions accounts or writes a row.
import { isUuidShape, toWire, type Currency } from '@zuz/domain';
import type { AuditService } from '../audit/service.ts';
import type { IdentityRepository, UserAccount } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { A_MEMBERSHIP } from '../billing/memberships.ts';
import type { Database } from '../db.ts';
import { sha256Url } from '../crypto/hash.ts';
import type { PostgresLedger } from '../ledger/post.ts';
import { iso } from '../dates.ts';
import type { P2pLimitService, RiskTier } from '../p2p/limits.ts';
import { RISK_TIER_FLAG } from '../p2p/risk-tier-change.ts';

export interface CustomerSummary {
  partyId: string;
  /** org.member name when the roster knows the person; otherwise "Member •••• 4567". */
  displayName: string;
  /** Last four digits only. */
  phoneMasked: string;
  status: UserAccount['status'];
  /** Locale of the most recent consent; 'en' before any consent. */
  locale: 'en' | 'he';
  mode: 'member' | 'funder' | 'both';
  createdAt: string;
}

export interface FeeAuthorizationView {
  id: string;
  holderKind: 'member_enrolment' | 'institution';
  enrolmentId?: string;
  institutionId: string;
  institutionName?: string;
  signerRole: 'member' | 'institution_signatory';
  agreementVersion: number;
  agreementHash: string;
  fee: { minor: string; currency: Currency };
  grantedAt: string;
  revokedAt?: string;
  revocationReason?: 'member' | 'superseded' | 'account_closed' | 'staff';
}

export interface Customer360 extends CustomerSummary {
  restrictedUntil?: string;
  /** The member's risk level (T-1912); present only while `compliance.riskTierChange` is on. */
  riskTier?: RiskTier;
  /**
   * From identity.kyc_session (T-0925): verified at the highest approved tier, else the latest session's
   * state (review reads as pending); `none` before any session. Never a document or an image: none is stored.
   */
  kyc: { status: 'none' | 'pending' | 'verified' | 'rejected'; tier?: 'T1' | 'T2'; provider?: string; checkedAt?: string };
  memberships: { id: string; planCode: string; status: 'incomplete' | 'active' | 'past_due' | 'paused' | 'cancelled'; role: 'member' | 'funder'; counterpartyId: string; institutionName?: string; currentPeriodEnd?: string }[];
  purses: { id: string; currency: Currency; available: { minor: string; currency: Currency }; holds: { minor: string; currency: Currency } }[];
  /** From cards.card (T-0925), newest first; `tokens` counts active wallet tokens. Never more than the last four digits. */
  cards: { id: string; last4: string; type: 'virtual' | 'physical'; status: 'inactive' | 'active' | 'frozen' | 'closed'; tokens: number }[];
  openCases: { id: string; kind: string; severity: 'low' | 'medium' | 'high' | 'critical'; status: 'open' | 'investigating'; openedAt: string }[];
  consents: { document: string; version: number; hash: string; acceptedAt: string }[];
  grants: { id: string; clientName: string; clientId: string; scopes: string[]; createdAt: string; lastUsedAt?: string; revokedAt?: string }[];
  /** T-1529: read-only; the IP address and device of a grant are evidence kept in the record and never leave it here. */
  feeAuthorizations: FeeAuthorizationView[];
  audit: { at: string; actorId: string; actorRole: string; action: string; reason: string }[];
}

export interface CustomerReadModelDeps {
  db: Database;
  identity: IdentityRepository;
  ledger: PostgresLedger;
  audit: AuditService;
  flags: FeatureFlags;
  limits: Pick<P2pLimitService, 'tierOf'>;
}

const E164 = /^\+[1-9]\d{5,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SEARCH_LIMIT = 20;
const AUDIT_TAIL = 20;
const FEE_AUTHORIZATION_LIMIT = 50;

/** +972501234567 → "•••• 4567". Country codes narrow a person down too, so only the tail survives. */
export const maskPhone = (e164: string): string => `•••• ${e164.slice(-4)}`;

/** The same hash org.invite stores for a recipient address (institutions/invites.ts). */
const recipientHash = (email: string): string => sha256Url(email.toLowerCase());

/** Escapes LIKE metacharacters so a query of "%" does not match everyone. */
const likeContains = (q: string): string => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;


export class CustomerReadModel {
  private readonly d: CustomerReadModelDeps;
  constructor(d: CustomerReadModelDeps) {
    this.d = d;
  }

  /**
   * Phone (E.164, exact), party id (exact), email (exact, via the roster invite hash) or roster name
   * (contains, case-insensitive). The operator must know the full number to find someone by it;
   * results carry only the masked tail.
   */
  async search(query: string): Promise<CustomerSummary[]> {
    const q = query.trim();
    if (!q) return [];
    const users = await this.candidates(q);
    return Promise.all(users.map((u) => this.summary(u)));
  }

  /** The reason of a risk level change is for the roles that read it: without `riskReasons` the audit entry stays and its reason is empty. */
  async get(partyId: string, opts: { riskReasons?: boolean } = {}): Promise<Customer360 | undefined> {
    const user = await this.d.identity.findUser(partyId);
    if (!user) return undefined;
    const [summary, restriction, memberships, purses, kyc, cards, openCases, consents, grants, feeAuthorizations, audit] = await Promise.all([
      this.summary(user),
      this.d.identity.getRestriction(partyId),
      this.memberships(partyId),
      this.purses(partyId),
      this.kyc(partyId),
      this.cards(partyId),
      this.openCases(partyId),
      this.consents(partyId),
      this.grants(partyId),
      this.feeAuthorizations(partyId),
      this.d.audit.list(partyId, AUDIT_TAIL),
    ]);
    const riskTier = (await this.d.flags.isOn(RISK_TIER_FLAG)) ? await this.d.limits.tierOf(partyId) : undefined;
    return {
      ...summary,
      ...(riskTier ? { riskTier } : {}),
      ...(restriction ? { restrictedUntil: restriction.until } : {}),
      kyc,
      memberships,
      purses,
      cards,
      openCases,
      consents,
      grants,
      feeAuthorizations,
      audit: audit.map((e) => ({ at: e.at, actorId: e.actorId, actorRole: e.actorRole, action: e.action, reason: !opts.riskReasons && e.action.startsWith('risk_tier.') ? '' : e.reason })),
    };
  }

  private async candidates(q: string): Promise<UserAccount[]> {
    if (E164.test(q)) return compact([await this.d.identity.findUserByPhone(q)]);
    if (isUuidShape(q)) return compact([await this.d.identity.findUser(q.toLowerCase())]);
    const ids = EMAIL.test(q)
      ? await this.d.db.query<{ member_party_id: string }>(
          `select distinct m.member_party_id from org.invite i join org.member m on m.id = i.member_id where i.recipient_hash = $1 and m.member_party_id is not null limit $2`,
          [recipientHash(q), SEARCH_LIMIT],
        )
      : await this.d.db.query<{ member_party_id: string }>(
          `select distinct member_party_id from org.member where member_party_id is not null and member_name ilike $1 escape '\\' limit $2`,
          [likeContains(q), SEARCH_LIMIT],
        );
    const users = await this.d.identity.findUsers(ids.rows.map((r) => r.member_party_id));
    return compact(ids.rows.map((r) => users.get(r.member_party_id)));
  }

  private async summary(u: UserAccount): Promise<CustomerSummary> {
    const [name, locale, roles] = await Promise.all([
      this.d.db.query<{ member_name: string }>(`select member_name from org.member where member_party_id = $1 order by updated_at desc limit 1`, [u.partyId]),
      this.d.db.query<{ locale: 'en' | 'he' }>(`select locale from legal.consent where party_id = $1 order by accepted_at desc limit 1`, [u.partyId]),
      this.d.db.query<{ as_member: boolean; as_funder: boolean }>(
        `select exists(select 1 from billing.membership where member_party_id = $1 and ${A_MEMBERSHIP}) as as_member, exists(select 1 from billing.membership where funder_party_id = $1 and ${A_MEMBERSHIP}) as as_funder`,
        [u.partyId],
      ),
    ]);
    const r = roles.rows[0];
    const mode = r?.as_member && r.as_funder ? 'both' : r?.as_funder ? 'funder' : 'member';
    const phoneMasked = maskPhone(u.phone);
    return { partyId: u.partyId, displayName: name.rows[0]?.member_name ?? `Member ${phoneMasked}`, phoneMasked, status: u.status, locale: locale.rows[0]?.locale ?? 'en', mode, createdAt: u.createdAt };
  }

  private async memberships(partyId: string): Promise<Customer360['memberships']> {
    const r = await this.d.db.query<{ id: string; plan_code: string; status: Customer360['memberships'][number]['status']; member_party_id: string; funder_party_id: string; current_period_end: string | Date | null; institution_name: string | null }>(
      `select m.id, m.plan_code, m.status, m.member_party_id, m.funder_party_id, m.current_period_end,
              (select i.name from org.member om join org.institution i on i.id = om.institution_id where om.member_party_id = m.member_party_id order by om.updated_at desc limit 1) as institution_name
         from billing.membership m where (m.member_party_id = $1 or m.funder_party_id = $1) and ${A_MEMBERSHIP} order by m.created_at desc`,
      [partyId],
    );
    return r.rows.map((m) => ({
      id: m.id,
      planCode: m.plan_code,
      status: m.status,
      role: m.member_party_id === partyId ? 'member' : 'funder',
      counterpartyId: m.member_party_id === partyId ? m.funder_party_id : m.member_party_id,
      ...(m.institution_name ? { institutionName: m.institution_name } : {}),
      ...(m.current_period_end ? { currentPeriodEnd: iso(m.current_period_end) } : {}),
    }));
  }

  /** Existing wallet and pending accounts only; a 360 read never provisions a purse. */
  private async purses(partyId: string): Promise<Customer360['purses']> {
    const r = await this.d.db.query<{ id: string; type: 'wallet' | 'pending'; currency: Currency }>(`select id, type, currency from ledger.account where owner_party_id = $1 and type in ('wallet', 'pending') order by currency::text, type`, [partyId]);
    const out: Customer360['purses'] = [];
    for (const wallet of r.rows.filter((a) => a.type === 'wallet')) {
      const pending = r.rows.find((a) => a.type === 'pending' && a.currency === wallet.currency);
      // Credit-normal: negate ledger balances to show what the member owns.
      const available = -(await this.d.ledger.balance(wallet.id, wallet.currency));
      const holds = pending ? -(await this.d.ledger.balance(pending.id, pending.currency)) : 0n;
      out.push({ id: wallet.id, currency: wallet.currency, available: toWire({ minor: available, currency: wallet.currency }), holds: toWire({ minor: holds, currency: wallet.currency }) });
    }
    return out;
  }

  /** The same reading as KycService.status: the highest approved tier wins over a later session's state. */
  private async kyc(partyId: string): Promise<Customer360['kyc']> {
    const r = await this.d.db.query<{ tier: 'T1' | 'T2'; status: 'pending' | 'approved' | 'rejected' | 'review'; provider: string; decided_at: string | Date | null; started_at: string | Date }>(
      `select tier, status, provider, decided_at, started_at from identity.kyc_session where party_id = $1 order by started_at desc, (decided_at is null) desc, session_id desc`,
      [partyId],
    );
    const approved = r.rows.filter((x) => x.status === 'approved').sort((a, b) => (a.tier === b.tier ? 0 : a.tier === 'T2' ? -1 : 1))[0];
    if (approved) return { status: 'verified', tier: approved.tier, provider: approved.provider, checkedAt: iso(approved.decided_at ?? approved.started_at) };
    const latest = r.rows[0];
    if (!latest) return { status: 'none' };
    return { status: latest.status === 'rejected' ? 'rejected' : 'pending', provider: latest.provider, checkedAt: iso(latest.decided_at ?? latest.started_at) };
  }

  private async cards(partyId: string): Promise<Customer360['cards']> {
    const r = await this.d.db.query<{ id: string; last4: string; type: 'virtual' | 'physical'; status: 'inactive' | 'active' | 'frozen' | 'closed'; tokens: number }>(
      `select c.id, c.last4, c.type, c.status, (select count(*)::int from cards.card_token t where t.card_id = c.id and t.status = 'active') as tokens
         from cards.card c where c.party_id = $1 order by c.issued_at desc, c.id desc`,
      [partyId],
    );
    return r.rows.map((c) => ({ id: c.id, last4: c.last4, type: c.type, status: c.status, tokens: c.tokens }));
  }

  /** Cases whose payload names one of the party's ledger accounts (balance breaks, suspense). */
  private async openCases(partyId: string): Promise<Customer360['openCases']> {
    const r = await this.d.db.query<{ id: string; kind: string; severity: Customer360['openCases'][number]['severity']; status: 'open' | 'investigating'; opened_at: string | Date }>(
      `select c.id, c.kind, c.severity, c.status, c.opened_at from ops.case c join ledger.account a on a.id::text = c.payload->>'accountId'
        where a.owner_party_id = $1 and c.status in ('open', 'investigating') order by c.opened_at desc`,
      [partyId],
    );
    return r.rows.map((c) => ({ id: c.id, kind: c.kind, severity: c.severity, status: c.status, openedAt: iso(c.opened_at) }));
  }

  private async consents(partyId: string): Promise<Customer360['consents']> {
    const r = await this.d.db.query<{ doc_key: string; version: number; hash: string; accepted_at: string | Date }>(`select doc_key, version, hash, accepted_at from legal.consent where party_id = $1 order by accepted_at desc`, [partyId]);
    return r.rows.map((c) => ({ document: c.doc_key, version: Number(c.version), hash: c.hash, acceptedAt: iso(c.accepted_at) }));
  }

  private async grants(partyId: string): Promise<Customer360['grants']> {
    const r = await this.d.db.query<{ id: string; client_id: string; name: string; scopes: string[]; created_at: string | Date; last_used_at: string | Date | null; revoked_at: string | Date | null }>(
      `select g.id, g.client_id, c.name, g.scopes, g.created_at, g.last_used_at, g.revoked_at from agent.grant g join agent.client c on c.client_id = g.client_id where g.party_id = $1 order by (g.status = 'active') desc, g.created_at desc`,
      [partyId],
    );
    return r.rows.map((g) => ({ id: g.id, clientName: g.name, clientId: g.client_id, scopes: g.scopes, createdAt: iso(g.created_at), ...(g.last_used_at ? { lastUsedAt: iso(g.last_used_at) } : {}), ...(g.revoked_at ? { revokedAt: iso(g.revoked_at) } : {}) }));
  }

  /**
   * The authorizations the party signed in any role, plus member-enrolment ones on the party's own enrolments, with
   * their revocation. Reads whatever billing.monthlyFee says: evidence stays readable after the flag goes off. Never
   * selects ip or device_id.
   */
  private async feeAuthorizations(partyId: string): Promise<Customer360['feeAuthorizations']> {
    const r = await this.d.db.query<{
      id: string;
      holder_kind: FeeAuthorizationView['holderKind'];
      enrolment_id: string | null;
      institution_id: string;
      institution_name: string | null;
      signer_role: FeeAuthorizationView['signerRole'];
      agreement_version: number;
      agreement_hash: string;
      monthly_fee_minor: string | bigint;
      currency: Currency;
      granted_at: string | Date;
      revoked_at: string | Date | null;
      reason: FeeAuthorizationView['revocationReason'] | null;
    }>(
      `select a.id, a.holder_kind, a.enrolment_id, a.institution_id, i.name as institution_name, a.signer_role, a.agreement_version, a.agreement_hash,
              a.monthly_fee_minor, a.currency, a.granted_at, v.revoked_at, v.reason
         from billing.fee_authorization a
         left join billing.fee_authorization_revocation v on v.authorization_id = a.id
         left join org.institution i on i.id = a.institution_id
        where a.signer_party_id = $1
           or (a.holder_kind = 'member_enrolment' and a.enrolment_id in (select m.id from org.member m where m.member_party_id = $1))
        order by a.granted_at desc, a.id desc limit $2`,
      [partyId, FEE_AUTHORIZATION_LIMIT],
    );
    return r.rows.map((a) => ({
      id: a.id,
      holderKind: a.holder_kind,
      ...(a.enrolment_id ? { enrolmentId: a.enrolment_id } : {}),
      institutionId: a.institution_id,
      ...(a.institution_name ? { institutionName: a.institution_name } : {}),
      signerRole: a.signer_role,
      agreementVersion: Number(a.agreement_version),
      agreementHash: a.agreement_hash,
      fee: toWire({ minor: BigInt(a.monthly_fee_minor), currency: a.currency }),
      grantedAt: iso(a.granted_at),
      ...(a.revoked_at ? { revokedAt: iso(a.revoked_at) } : {}),
      ...(a.reason ? { revocationReason: a.reason } : {}),
    }));
  }
}

const compact = <T>(xs: readonly (T | undefined)[]): T[] => xs.filter((x): x is T => x !== undefined);
