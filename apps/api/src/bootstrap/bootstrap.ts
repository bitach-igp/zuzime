// Production bootstrap core (T-0046): what a fresh staging or production database needs before the first request and that no
// migration, flow or console screen can create. It only inserts what is missing; the row's own unique key is its idempotency key
// (ledger.account: owner, type, currency), so a second run creates nothing. `run` is pure of process state: the caller passes the
// database and the environment name, so tests drive it on PGlite and `index.ts` binds node-postgres.
//
// The ledger accounts write no audit entry: the task's own log line per account is the record. The founding window (T-1486, ADR-020
// section 6) writes one `zuz_staff.founding_issued` row per founding code, in the same transaction as the code.
//
// What it does NOT do, and why (docs/setup/bootstrap.md):
//   - legal documents: legal.document_version has no draft state, a row is published at once; placeholder text would go live.
//   - plans: an empty billing.plan is the catalogue the A13 propose/approve flow starts from; prices are finance's to enter.
import { newInviteCode, inviteHash, FOUNDING_INVITE_TTL_MS } from '../admin/staff-invites.ts';
import { StaffRepository } from '../admin/staff-repository.ts';
import { AuditService } from '../audit/service.ts';
import type { PiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { CURRENCIES, ensureAccountRowReport, SYSTEM_OWNER, type AccountType } from '../ledger/accounts.ts';

/** Environments the bootstrap runs in. `development`, `test` and `preview` use the demo seed (T-0032); anything else is refused. */
export const BOOTSTRAP_ENVS = ['staging', 'prod'] as const;

/**
 * Every system account kind the code reads or posts to (`systemAccount(` / `findSystemAccount(` in apps/api/src):
 * fx_position, fee_income (FX, p2p, loads, closure, card authorisation and settlement, add-on orders), partner_settlement
 * (deposits, loads, closure, card settlement, payouts), addon_payable (add-on orders) and suspense (a load to a closed member's
 * purse, held until the payer is refunded: T-1351; also an ops case kind). payout_reserve and institution_master are per institution, so no system account of those kinds exists; interchange_income is
 * in the enum but nothing posts to it. A kind added to the code is added here, and the test lists the source to catch it.
 */
export const BOOTSTRAP_SYSTEM_ACCOUNTS = ['fx_position', 'fee_income', 'partner_settlement', 'addon_payable', 'suspense'] as const satisfies readonly Exclude<AccountType, 'wallet' | 'pending'>[];

export interface BootstrapOptions {
  appEnv: string | undefined;
  /** One to three founding admins from the command line; with none, only the ledger accounts are bootstrapped. Needs `cipher`. */
  adminEmails?: readonly string[] | undefined;
  /** Seals and blind-indexes the addresses, built from PII_DATA_KEY and PII_INDEX_KEY like the API's. */
  cipher?: PiiCipher | undefined;
  now?: Date | undefined;
}

/** One printed founding code: the masked address, the code (shown once, in this line only) and its expiry. */
export interface FoundingIssue {
  email: string;
  code: string;
  expiresAt: string;
}

export interface BootstrapReport {
  created: string[];
  existing: string[];
  /** Read-only observations and the steps this command does not take. */
  notes: string[];
  founding: FoundingIssue[];
}

export class BootstrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BootstrapError';
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** `a***@d***.com`: enough to tell a typo from the intended address, never the address. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return `${email[0] ?? ''}***@${domain[0] ?? ''}***${dot >= 0 ? domain.slice(dot) : ''}`;
}

export function assertBootstrapEnv(appEnv: string | undefined): asserts appEnv is (typeof BOOTSTRAP_ENVS)[number] {
  if (!(BOOTSTRAP_ENVS as readonly (string | undefined)[]).includes(appEnv)) {
    throw new BootstrapError(`refused: APP_ENV must be one of ${BOOTSTRAP_ENVS.join(', ')} (got ${appEnv ? JSON.stringify(appEnv) : 'nothing'}); the demo seed is for the other environments`);
  }
}

export const MAX_FOUNDING_ADMINS = 3;
export const FOUNDING_CLOSED_NOTE = 'founding window closed: add staff in the admin console';

/** Trimmed, lower-cased, one to three, distinct, each an address. A refusal names the rule, never an address. */
export function normaliseAdminEmails(raw: readonly string[]): string[] {
  const emails = raw.map((e) => e.trim().toLowerCase());
  if (emails.length === 0) throw new BootstrapError('refused: --admin-email <address> is required (one to three); there is no default');
  if (emails.length > MAX_FOUNDING_ADMINS) throw new BootstrapError(`refused: at most ${MAX_FOUNDING_ADMINS} --admin-email addresses`);
  if (emails.some((e) => !EMAIL.test(e) || e.length > 254)) throw new BootstrapError('refused: --admin-email is not an e-mail address');
  if (new Set(emails).size !== emails.length) throw new BootstrapError('refused: an --admin-email address was given twice');
  return emails;
}

/**
 * Opens the founding window for the addresses (ADR-020 section 6; T-1489's demo seed reuses it). One transaction under T-1508's
 * founding advisory lock, taken first (the enrolment's lock order: founding lock, invite, account, then the audit chain's own lock),
 * so the admin count it decides on is the count an enrolment would see. With two admins active nothing is issued. An address is
 * never reinstated: suspended, or with a live invite or open change of another kind, it is refused. The codes are returned to the
 * caller to print once; only their hash is stored, and the audit row carries neither code, hash nor address.
 */
export async function issueFoundingInvites(db: Database, cipher: PiiCipher, emails: readonly string[], now: Date): Promise<{ issued: (FoundingIssue & { staffId: string; inviteId: string })[]; notes: string[] }> {
  const list = normaliseAdminEmails(emails);
  const audit = new AuditService(db);
  return new StaffRepository(db, cipher).transaction(async (tx) => {
    const out: { issued: (FoundingIssue & { staffId: string; inviteId: string })[]; notes: string[] } = { issued: [], notes: [] };
    await tx.lockFounding();
    if ((await tx.activeAdminCount()) >= 2) {
      out.notes.push(FOUNDING_CLOSED_NOTE);
      return out;
    }
    for (const email of list) {
      const masked = maskEmail(email);
      let staffId: string;
      const found = await tx.findAccountByEmail(email);
      if (found) {
        if (found.status === 'active') {
          out.notes.push(`${masked}: already active`);
          continue;
        }
        // Only a founding admin's own invited account is re-issued: an invitee with another role is the invite flow's.
        if (found.status !== 'invited' || found.createdVia !== 'founding' || !(await tx.liveRoles(found.id)).includes('admin') || (await tx.hasPendingInviteOrChange(found.id, now))) {
          out.notes.push(`${masked}: refused: suspended or pending`);
          continue;
        }
        staffId = found.id;
        await tx.revokeFoundingInvitesOf(staffId, now);
        // Lock order: founding lock, invite row (the revoke), then the account row; the status is re-read under that lock.
        if ((await tx.lockAccount(staffId)) !== 'invited') {
          out.notes.push(`${masked}: refused: suspended or pending`);
          continue;
        }
      } else {
        staffId = await tx.createAccount({ displayName: email.slice(0, email.lastIndexOf('@')).slice(0, 120), email, status: 'invited', createdVia: 'founding', now });
        await tx.grantRole({ staffId, role: 'admin', now });
      }
      const code = newInviteCode();
      const expiresAt = new Date(now.getTime() + FOUNDING_INVITE_TTL_MS);
      const inviteId = await tx.createInvite({ staffId, kind: 'founding', codeHash: inviteHash(code), issuedAt: now, expiresAt });
      await audit.record({ actorId: SYSTEM_OWNER, actorRole: 'bootstrap', action: 'zuz_staff.founding_issued', subject: staffId, reason: 'bootstrap founding window', payload: { inviteId, expiresAt: expiresAt.toISOString() } }, now, tx.db);
      out.issued.push({ email: masked, code, expiresAt: expiresAt.toISOString(), staffId, inviteId });
    }
    return out;
  });
}

export async function run(db: Database, opts: BootstrapOptions): Promise<BootstrapReport> {
  assertBootstrapEnv(opts.appEnv);
  const emails = opts.adminEmails && opts.adminEmails.length > 0 ? normaliseAdminEmails(opts.adminEmails) : undefined;
  if (emails && !opts.cipher) throw new BootstrapError('PII_DATA_KEY and PII_INDEX_KEY are required to issue founding codes');
  const report: BootstrapReport = { created: [], existing: [], notes: [], founding: [] };

  for (const type of BOOTSTRAP_SYSTEM_ACCOUNTS) {
    for (const currency of CURRENCIES) {
      // The (owner, type, currency) unique key is the idempotency key; of two racing runs exactly one inserts and reports it.
      const { created } = await ensureAccountRowReport(db, SYSTEM_OWNER, type, currency);
      (created ? report.created : report.existing).push(`system account ${type} ${currency}`);
    }
  }
  const docs = await db.query<{ doc_key: string }>('select distinct doc_key from legal.document_version');
  report.notes.push(`legal: ${docs.rows.length} of 7 document kinds have a version; nothing created (no draft state), enter the text in the console`);
  const plans = await db.query<{ n: string }>('select count(*)::text as n from billing.plan');
  report.notes.push(`plans: ${plans.rows[0]?.n ?? '0'} in the catalogue; nothing created (prices go through the A13 propose/approve flow)`);
  // Last, after every read that can fail: a committed, audited code must always reach the printed report.
  if (emails && opts.cipher) {
    const { issued, notes } = await issueFoundingInvites(db, opts.cipher, emails, opts.now ?? new Date());
    report.founding.push(...issued.map(({ email, code, expiresAt }) => ({ email, code, expiresAt })));
    report.notes.push(...notes);
  }
  return report;
}
