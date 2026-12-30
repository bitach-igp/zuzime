// Institution payout accounts (T-0623, REQ-INS-012, ADR-017): an institution pays out only to its own bank
// account, verified as held in its registered name. Suppliers are paid by the institution from there (decision
// 2026-10-20, until the bank answers question 9 of docs/bank-review/institution-kyb.md).
// - Compliance records the account with the holder name the bank's ownership letter states and a reference to
//   that letter. It is refused unless that name matches the registered name the identifier check recorded
//   (T-0622).
// - The account takes effect only when a different compliance member approves it: changing where an
//   institution's money goes is the classic fraud, so in production it is never one person's call (`approvals/own-approval.ts`).
// - A replacement waits the same way, and payouts stop until it is approved. A replaced record is not approved.
// - The second approval counts only while the member who recorded the account is still in compliance (T-2125).
// - A payout to any other account is refused and opens a compliance case.
import { createHash } from 'node:crypto';
import { DomainError, isUuidShape, uuidv7, type Currency } from '@zuz/domain';
import { ownApprovalIn, ownApprovalNote } from '../approvals/own-approval.ts';
import type { Approver } from '../approvals/service.ts';
import type { Standing } from '../approvals/standing.ts';
import type { AuditService } from '../audit/service.ts';
import { isPgError, PG, type Database } from '../db.ts';
import { requireStaff, staffActor } from '../admin/staff-token.ts';
import { created, ok, requireIdempotencyKey, route, type Handler, type HttpRequest } from '../http.ts';
import { checkPayee, maskIban } from '../payouts/iban.ts';
import { iso } from '../dates.ts';
import { openCase } from '../ops/cases.ts';

export interface PayoutAccount {
  id: string;
  currency: Currency;
  ibanMasked: string;
  holderName: string;
  evidenceRef: string;
  /** `active`: the latest and approved; `pending`: the latest, waiting for a second compliance member; `superseded`: replaced. */
  status: 'active' | 'pending' | 'superseded';
  recordedBy: string;
  recordedAt: string;
  approvedBy?: string;
  approvedAt?: string;
}

interface Row {
  id: string;
  institution_id: string;
  currency: Currency;
  iban: string;
  holder_name: string;
  evidence_ref: string;
  recorded_by: string;
  recorded_at: string | Date;
  approved_by: string | null;
  approved_at: string | Date | null;
}

/** Trailing legal forms a register or a bank letter may add or leave off. */
const LEGAL_FORMS = /\s*(?:\(?ע"?ר\)?|\(?חל"?צ\)?|בע"?מ|ltd|limited|inc|incorporated|corp|corporation|llc)\s*$/iu;

/** "Yeshivat Example (ע"ר)" and "YESHIVAT EXAMPLE" are the same holder; punctuation, case and legal forms aside. */
export function sameHolder(a: string, b: string): boolean {
  const norm = (s: string) => {
    let t = s.normalize('NFKC').toLowerCase().replace(/[׳״'"`]/g, '"').replace(/[.,]+/g, ' ').trim();
    for (let i = 0; i < 2; i++) t = t.replace(LEGAL_FORMS, '');
    return t.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  };
  const x = norm(a);
  return x.length > 0 && x === norm(b);
}

export class PayoutAccounts {
  private readonly db: Database;
  private readonly audit: AuditService;
  private readonly standing: Standing | undefined;
  private readonly appEnv: string | undefined;
  /** `standing` says who still holds a role (T-2124); without it nothing is approved. `appEnv`: the deployment as stated, never defaulted (T-2322). */
  constructor(db: Database, audit: AuditService, standing?: Standing, appEnv?: string) {
    this.db = db;
    this.audit = audit;
    this.standing = standing;
    this.appEnv = appEnv;
  }

  async list(institutionId: string): Promise<PayoutAccount[]> {
    await this.requireInstitution(institutionId);
    const rows = await this.rows(institutionId);
    const latest = new Map<Currency, string>();
    for (const r of rows) if (!latest.has(r.currency)) latest.set(r.currency, r.id);
    return rows.map((r) => view(r, latest.get(r.currency) === r.id));
  }

  /** Compliance records the account; a retry with the same key answers it. It takes effect on a second approval. */
  async record(institutionId: string, input: { iban: unknown; holderName: unknown; evidenceRef: unknown }, key: string, actor: Approver, now: Date): Promise<PayoutAccount> {
    await this.requireInstitution(institutionId);
    const check = checkPayee({ iban: input.iban, name: input.holderName });
    if (!check.ok) throw new DomainError('VALIDATION_FAILED', 'The account could not be validated', { problems: check.problems });
    const evidenceRef = typeof input.evidenceRef === 'string' ? input.evidenceRef.trim() : '';
    if (!evidenceRef || evidenceRef.length > 500) throw new DomainError('VALIDATION_FAILED', 'evidenceRef must say where the bank\'s ownership letter is kept');
    const registered = await this.registeredName(institutionId);
    if (!registered) throw new DomainError('VALIDATION_FAILED', 'No registered name yet: run the KYB identifier check first', { reason: 'no_registered_name' });
    if (!sameHolder(check.name, registered)) throw new DomainError('VALIDATION_FAILED', 'The account holder is not the institution\'s registered name', { reason: 'holder_not_registered_name', registeredName: registered });
    const id = uuidv7(now);
    try {
      await this.db.query('insert into org.payout_account (id, institution_id, idempotency_key, currency, iban, holder_name, evidence_ref, recorded_by, recorded_at) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [id, institutionId, key, 'ILS', check.iban, check.name, evidenceRef, actor.partyId, now]);
    } catch (e) {
      if (!isPgError(e, PG.UNIQUE_VIOLATION)) throw e;
      const prior = (await this.db.query<Row>(`${SELECT} where a.idempotency_key = $1`, [key])).rows[0]!;
      if (prior.institution_id !== institutionId || prior.iban !== check.iban) throw new DomainError('IDEMPOTENCY_CONFLICT', 'This Idempotency-Key recorded a different account');
      return (await this.list(institutionId)).find((a) => a.id === prior.id)!;
    }
    await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.payout_account.record', subject: institutionId, reason: `Payout account ••••${check.last4} for ${check.name}`, payload: { accountId: id, ibanLast4: check.last4, evidenceRef } }, now);
    return (await this.list(institutionId)).find((a) => a.id === id)!;
  }

  /** A different compliance member approves the latest record; then the account is where payouts go. */
  async approve(accountId: string, actor: Approver, now: Date): Promise<PayoutAccount> {
    const r = isUuidShape(accountId) ? (await this.db.query<Row>(`${SELECT} where a.id = $1`, [accountId])).rows[0] : undefined;
    if (!r) throw new DomainError('NOT_FOUND', 'Payout account not found');
    if (r.approved_by) return (await this.list(r.institution_id)).find((a) => a.id === accountId)!;
    if (r.recorded_by === actor.partyId && !ownApprovalIn(this.appEnv)) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The member who recorded the account cannot approve it');
    const wrote = await this.db.transaction(async (tx) => {
      // A record's insert takes a key-share lock on its institution's row (the foreign key), which this lock excludes: the record read
      // as the latest stays the latest until the approval commits.
      await tx.query('select 1 from org.institution where id = $1 for update', [r.institution_id]);
      if ((await tx.query('select 1 from org.payout_account_approval where account_id = $1', [accountId])).rows.length) return false;
      const latest = (await tx.query<{ id: string }>('select id from org.payout_account where institution_id = $1 and currency = $2 order by seq desc limit 1', [r.institution_id, r.currency])).rows[0]!;
      if (latest.id !== accountId) throw new DomainError('IDEMPOTENCY_CONFLICT', 'A newer record has replaced this payout account', { reason: 'replaced' });
      // Read on this transaction with a share lock, so a loss of the role and this approval take turns. The kind names a decision of Zuz staff.
      const recorder = await this.standing?.(tx, { kind: 'kyb_decision', scope: 'platform', payload: {} }, [{ partyId: r.recorded_by, role: 'compliance' }]);
      if (!recorder?.length) throw new DomainError('IDEMPOTENCY_CONFLICT', 'The member who recorded this account is not in compliance now; someone who has the role records it again', { reason: 'recorder_not_in_compliance' });
      await tx.query('insert into org.payout_account_approval (account_id, approved_by, approved_at) values ($1, $2, $3)', [accountId, actor.partyId, now]);
      return true;
    });
    if (wrote) await this.audit.record({ actorId: actor.partyId, actorRole: actor.role, action: 'institution.payout_account.approve', subject: r.institution_id, reason: `Payout account ••••${r.iban.slice(-4)} approved`, payload: { accountId, recordedBy: r.recorded_by, approvedBy: actor.partyId, ...ownApprovalNote(r.recorded_by, actor) } }, now);
    return (await this.list(r.institution_id)).find((a) => a.id === accountId)!;
  }

  /** The account an institution withdraws to now, in full, for the payout itself; never sent to a client. */
  async active(institutionId: string): Promise<{ iban: string; holderName: string } | undefined> {
    const [latest] = await this.rows(institutionId, 'ILS');
    return latest?.approved_by ? { iban: latest.iban, holderName: latest.holder_name } : undefined;
  }

  /** What the institution's own finance staff see (T-0625), from the latest record: its account, masked, once approved; else that a change waits. */
  async summary(institutionId: string): Promise<{ account?: { ibanMasked: string; holderName: string }; changePending: boolean }> {
    const [latest] = await this.rows(institutionId, 'ILS');
    return latest?.approved_by ? { account: { ibanMasked: maskIban(latest.iban), holderName: latest.holder_name }, changePending: false } : { changePending: !!latest };
  }

  /**
   * The payout gate: the IBAN must be the institution's active account. Anything else is refused. A
   * different IBAN also opens a compliance case, keyed by the payout's key so a retry opens one.
   */
  async requirePayee(institutionId: string, iban: string, payoutKey: string, now: Date): Promise<void> {
    const [latest] = await this.rows(institutionId, 'ILS');
    if (!latest) throw new DomainError('VALIDATION_FAILED', 'The institution has no verified payout account yet', { reason: 'no_verified_account' });
    if (!latest.approved_by) throw new DomainError('VALIDATION_FAILED', 'The institution\'s new payout account is waiting for a second compliance approval', { reason: 'account_pending_approval' });
    if (latest.iban === iban) return;
    const hash = createHash('sha256').update(iban).digest('hex').slice(0, 16);
    await openCase(this.db, { kind: 'payout_account_mismatch', dedupeKey: `payout-account-mismatch:${payoutKey}`, severity: 'high', payload: { institutionId, ibanLast4: iban.slice(-4), ibanHash: hash, payoutKey }, now });
    throw new DomainError('VALIDATION_FAILED', 'Institution payouts go only to the institution\'s own verified account', { reason: 'not_own_account' });
  }

  /** The name the latest identifier check found on the register. */
  private async registeredName(institutionId: string): Promise<string | undefined> {
    const r = await this.db.query<{ name: string | null }>(`select detail->>'registeredName' as name from org.kyb_check where institution_id = $1 and kind = 'identifier' and person_id is null order by seq desc limit 1`, [institutionId]);
    return r.rows[0]?.name ?? undefined;
  }

  private async rows(institutionId: string, currency?: Currency): Promise<Row[]> {
    return (await this.db.query<Row>(`${SELECT} where a.institution_id = $1 and ($2::text is null or a.currency::text = $2) order by a.seq desc`, [institutionId, currency ?? null])).rows;
  }

  private async requireInstitution(id: string): Promise<void> {
    const r = isUuidShape(id) ? await this.db.query('select 1 from org.institution where id = $1', [id]) : { rowCount: 0 };
    if (!r.rowCount) throw new DomainError('NOT_FOUND', 'Institution not found');
  }
}

const SELECT = `select a.id, a.institution_id, a.currency, a.iban, a.holder_name, a.evidence_ref, a.recorded_by, a.recorded_at, p.approved_by, p.approved_at
                  from org.payout_account a left join org.payout_account_approval p on p.account_id = a.id`;

const view = (r: Row, latest: boolean): PayoutAccount => ({
  id: r.id,
  currency: r.currency,
  ibanMasked: maskIban(r.iban),
  holderName: r.holder_name,
  evidenceRef: r.evidence_ref,
  status: !latest ? 'superseded' : r.approved_by ? 'active' : 'pending',
  recordedBy: r.recorded_by,
  recordedAt: iso(r.recorded_at),
  ...(r.approved_by ? { approvedBy: r.approved_by, approvedAt: iso(r.approved_at!) } : {}),
});

const compliance = (req: HttpRequest): Approver => ({ ...staffActor(requireStaff(req, 'compliance')), role: 'compliance' });

/** /admin/institutions/{id}/payout-accounts and /admin/payout-accounts/{id}/approve: staff read, compliance writes. */
export function payoutAccountHandlers(accounts: PayoutAccounts): Record<'listAdminPayoutAccounts' | 'recordAdminPayoutAccount' | 'approveAdminPayoutAccount', Handler> {
  return {
    listAdminPayoutAccounts: route(async (req) => {
      requireStaff(req);
      return ok({ items: await accounts.list(req.params['id'] ?? '') });
    }),
    recordAdminPayoutAccount: route(async (req) => {
      const by = compliance(req);
      const b = (req.body ?? {}) as { iban?: unknown; holderName?: unknown; evidenceRef?: unknown };
      return created(await accounts.record(req.params['id'] ?? '', { iban: b.iban, holderName: b.holderName, evidenceRef: b.evidenceRef }, requireIdempotencyKey(req), by, req.now));
    }),
    approveAdminPayoutAccount: route(async (req) => ok(await accounts.approve(req.params['id'] ?? '', compliance(req), req.now))),
  };
}
