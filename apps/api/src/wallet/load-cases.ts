// The cases a load can open and the keys that make them one per transfer (T-0765, split from loads.ts): the vendor does not know a held
// load (`load_unknown`), the vendor refused the credit (`load_credit_refused`), and the vendor took money back after the wallet was
// credited (`load_returned_after_release`). The three openers share one reopen statement, `reopenableCase`. Moved from LoadService with
// the SQL, the keys and the payloads unchanged; the `refusals` counter stays on the service and counts on `openCreditCase`'s boolean.
import { DomainError, uuidv7 } from '@zuz/domain';
import type { Load as VendorLoad } from '@zuz/ports';
import type { SqlClient } from '../db.ts';
import { openCase, type CaseKind } from '../ops/cases.ts';
import type { Transfer } from '../transfers/service.ts';

/** The kinds this file opens (T-1765), one constant each: the ops queue lists them by these names. */
export const LOAD_UNKNOWN_CASE = 'load_unknown';
export const LOAD_CREDIT_REFUSED_CASE = 'load_credit_refused';
export const LOAD_RETURNED_CASE = 'load_returned_after_release';
export const LOAD_PAID_AFTER_EXPIRY_CASE = 'load_paid_after_expiry';
export const LOAD_PAID_AFTER_FAILURE_CASE = 'load_paid_after_failure';
export const LOAD_PAID_TWICE_CASE = 'load_paid_twice';

export const unknownLoadKey = (transferId: string): string => `load-unknown:${transferId}`;
export const creditCaseKey = (transferId: string): string => `load-credit:${transferId}`;
/** The one case per transfer for money the vendor holds that a return or reversal now contradicts (T-0742). */
export const returnedCaseKey = (transferId: string): string => `load-returned:${transferId}`;
/** The nightly load check's `topup_missing` case of a load, under the key that check opens it with. */
export const topUpMissingKey = (transferId: string): string => `hosted-load-recon:topup_missing:${transferId}`;

/** The failure code of a hosted load whose payment page lapsed (T-1460): a transfer failure code, free text like `VENDOR_FAILED`, not an HTTP error. */
export const PAGE_EXPIRED = 'PAGE_EXPIRED';
/** The failure code of a load whose request got no answer and that the vendor says was never made (T-2024). */
export const NO_CHARGE_FOUND = 'NO_CHARGE_FOUND';
/** Loads failed on the vendor showing no payment: a payment that comes after all opens a case (`openLateCase`) and posts nothing. */
export const ENDED_UNPAID: ReadonlySet<string | null | undefined> = new Set([PAGE_EXPIRED, NO_CHARGE_FOUND]);
/** The one case per transfer for a payment that arrived after its page was expired (T-1460). */
export const paidAfterExpiryKey = (transferId: string): string => `load-paid-after-expiry:${transferId}`;

/** The one case per transfer for a payment on a load that failed for another reason, or was cancelled or reversed (T-1473). */
export const paidAfterFailureKey = (transferId: string): string => `load-paid-after-failure:${transferId}`;

/** The one case per transfer for a load credited or being credited that holds two or more live payments (T-1467). */
export const paidTwiceKey = (transferId: string): string => `load-paid-twice:${transferId}`;

export interface ReopenableCase {
  kind: CaseKind;
  dedupeKey: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  payload: Record<string, unknown>;
  now: Date;
}

/**
 * Opens an `open` case, or reopens a resolved or dismissed one with this dedupe key (what people decided is kept in the payload under
 * `reopened`); an open or investigating one is left alone. True when a row was inserted or reopened. `ops/cases.ts` `openCase` never
 * reopens, so it cannot stand in.
 */
export async function reopenableCase(db: SqlClient, c: ReopenableCase): Promise<boolean> {
  const r = await db.query(
    `insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, $3, $4, 'open', $5, $6)
       on conflict (dedupe_key) do update set status = 'open', resolved_at = null, resolved_by = null, resolution = null,
         disposition = null, decided_by = null, decided_at = null, decision_note = null, assigned_to = null, assigned_at = null,
         payload = excluded.payload || jsonb_build_object('reopened', jsonb_build_object('at', excluded.opened_at, 'was', ops.case.status, 'resolution', ops.case.resolution))
       where ops.case.status in ('resolved', 'dismissed') returning id`,
    [uuidv7(c.now), c.kind, c.dedupeKey, c.severity, c.payload, c.now],
  );
  return r.rows.length > 0;
}

/** True while a case people have not decided exists for a held load the vendor does not know; a resolved or dismissed one lets it be asked again. */
export async function unknownLoadOpen(db: SqlClient, transferId: string): Promise<boolean> {
  return Boolean((await db.query(`select 1 from ops.case where dedupe_key = $1 and status in ('open', 'investigating')`, [unknownLoadKey(transferId)])).rows[0]);
}

export async function creditCase(db: SqlClient, transferId: string): Promise<{ open: boolean; attempt: number }> {
  const r = await db.query<{ status: string; payload: { attempt?: number } }>(`select status, payload from ops.case where dedupe_key = $1`, [creditCaseKey(transferId)]);
  const row = r.rows[0];
  return { open: row?.status === 'open' || row?.status === 'investigating', attempt: row ? (row.payload.attempt ?? 1) : 0 };
}

/**
 * The vendor took the money back (a return, a refund, a cancel) after the member's wallet was credited (T-0742), or the load was refused for a
 * closed member after a credit began (`MEMBER_CLOSED`: the vendor returned nothing): one case for people,
 * `load_returned_after_release`, high, per transfer. It moves nothing: no journal, no state change, no debit of the wallet (who bears
 * the loss is the owner's to decide). A resolved or dismissed case is reopened by a later report; an open one is left alone. The
 * payload holds ids, the amount and the code only. `stage` is `after_release` (the vendor read a settled load failed) or `before_journal` (our records show a credit began and no journal posted; the load is failed and its hold reversed), or
 * `after_topup` (T-2087: the load's payment to a per-diem was sent or may have been), which is read again on every sweep and so is opened once and never reopened.
 */
export async function openReturnedCase(db: SqlClient, transfer: Transfer, loadId: string, failureCode: string, stage: 'after_release' | 'before_journal' | 'after_topup', now: Date): Promise<void> {
  const dedupeKey = returnedCaseKey(transfer.id);
  const payload = { transferId: transfer.id, loadId, amount: { minor: transfer.amount.minor.toString(), currency: transfer.amount.currency }, memberPartyId: transfer.toPartyId, failureCode, reasonCode: failureCode, stage };
  if (stage === 'after_topup') await openCase(db, { kind: LOAD_RETURNED_CASE, dedupeKey, severity: 'high', now, payload });
  else await reopenableCase(db, { kind: LOAD_RETURNED_CASE, dedupeKey, severity: 'high', now, payload });
}

/** A resolved or dismissed case is reopened by the next refusal (the earlier decision is kept in the payload); an open one is left alone. True when a row was inserted or reopened. */
export async function openCreditCase(db: SqlClient, transfer: Transfer, loadId: string, reasonCode: string, attempt: number, now: Date): Promise<boolean> {
  return reopenableCase(db, {
    kind: LOAD_CREDIT_REFUSED_CASE, dedupeKey: creditCaseKey(transfer.id), severity: 'high', now,
    payload: { transferId: transfer.id, loadId, amount: { minor: transfer.amount.minor.toString(), currency: transfer.amount.currency }, reasonCode, attempt },
  });
}

/**
 * A case people resolved or dismissed while the vendor still does not know the load is reopened (what they decided is kept in the
 * payload), so the hold never stalls without anyone being told (T-0680); an open one is left alone.
 */
export async function openUnknownLoadCase(db: SqlClient, transfer: Transfer, loadId: string, now: Date): Promise<void> {
  await reopenableCase(db, {
    kind: LOAD_UNKNOWN_CASE, dedupeKey: unknownLoadKey(transfer.id), severity: 'high', now,
    payload: { transferId: transfer.id, loadId, state: transfer.state, amount: { minor: transfer.amount.minor.toString(), currency: transfer.amount.currency } },
  });
}

/**
 * The live Crowded payment ids a read lists in `metadata.livePaymentIds` (T-1467), as the adapter wrote them. None is `[]`. A part that is not a plain
 * token throws `PROVIDER_UNAVAILABLE`, never dropped: a dropped id is a payment unseen.
 */
export function livePaymentIds(load: VendorLoad): string[] {
  const raw = (load as { metadata?: Record<string, unknown> }).metadata?.['livePaymentIds'];
  if (typeof raw !== 'string') return [];
  const parts = raw.split(',').filter((x) => x !== '');
  for (const x of parts) if (!/^[A-Za-z0-9_:-]{1,200}$/.test(x)) throw new DomainError('PROVIDER_UNAVAILABLE', 'The funding provider listed a payment id that cannot be read');
  return parts;
}

/**
 * The one statement behind both payment cases (T-1467): `insert ... on conflict (dedupe_key) do update`, with no read first, so two events that
 * race cannot lose an id (Postgres takes the row lock inside the statement; the later one merges into the row the earlier committed).
 * `payload.paymentIds` is the sorted union of every id seen. An open or investigating row takes the union (and the new `vendorStatus`) in place;
 * a resolved or dismissed one is reopened as `reopenableCase` reopens it, only when the read carries an id the row has not stored (a payload with
 * none stores nothing, so every id is new once) or, for `load_paid_after_expiry`, when the vendor status changed. Posts nothing, moves nothing.
 */
export async function upsertPaymentCase(db: SqlClient, c: ReopenableCase & { paymentIds: readonly string[] }): Promise<void> {
  const ids = [...new Set(c.paymentIds)].sort();
  const decided = `ops.case.status in ('resolved', 'dismissed')`;
  const union = `(select coalesce(jsonb_agg(v order by v collate "C"), '[]'::jsonb) from (
        select jsonb_array_elements_text(coalesce(ops.case.payload->'paymentIds', '[]'::jsonb)) as v
        union select jsonb_array_elements_text(excluded.payload->'paymentIds')) u)`;
  const cleared = ['resolved_at', 'resolved_by', 'resolution', 'disposition', 'decided_by', 'decided_at', 'decision_note', 'assigned_to', 'assigned_at'];
  await db.query(
    `insert into ops.case (id, kind, dedupe_key, severity, status, payload, opened_at) values ($1, $2, $3, $4, 'open', $5, $6)
       on conflict (dedupe_key) do update set
         status = case when ${decided} then 'open' else ops.case.status end,
         ${cleared.map((col) => `${col} = case when ${decided} then null else ops.case.${col} end`).join(',\n         ')},
         payload = case when ${decided}
           then excluded.payload || jsonb_build_object('paymentIds', coalesce(${union}, '[]'::jsonb), 'reopened', jsonb_build_object('at', excluded.opened_at, 'was', ops.case.status, 'resolution', ops.case.resolution))
           else ops.case.payload || jsonb_build_object('paymentIds', coalesce(${union}, '[]'::jsonb))
             || case when excluded.payload ? 'vendorStatus' then jsonb_build_object('vendorStatus', excluded.payload->'vendorStatus') else '{}'::jsonb end
         end
       where not (coalesce(excluded.payload->'paymentIds', '[]'::jsonb) <@ coalesce(ops.case.payload->'paymentIds', '[]'::jsonb))
          or (excluded.kind = '${LOAD_PAID_AFTER_EXPIRY_CASE}' and ${decided} and ops.case.payload->>'vendorStatus' is distinct from excluded.payload->>'vendorStatus')`,
    [uuidv7(c.now), c.kind, c.dedupeKey, c.severity, { ...c.payload, paymentIds: ids }, c.now],
  );
}

/**
 * A second (or Nth) payment on one page of a load credited or being credited (T-1467): one case, `load_paid_twice`, high, per transfer. One payment is
 * credited once (the settle journal is one per load); the rest are surplus for people to refund or credit. It posts nothing and moves nothing. Ids and
 * the load's own amount only.
 */
export async function openPaidTwiceCase(db: SqlClient, transfer: Transfer, loadId: string | undefined, paymentIds: readonly string[], now: Date): Promise<void> {
  await upsertPaymentCase(db, {
    kind: LOAD_PAID_TWICE_CASE, dedupeKey: paidTwiceKey(transfer.id), severity: 'high', now, paymentIds,
    payload: { transferId: transfer.id, loadId, amount: { minor: transfer.amount.minor.toString(), currency: transfer.amount.currency }, memberPartyId: transfer.toPartyId, payerPartyId: transfer.fromPartyId, state: transfer.state },
  });
}

/**
 * A payment arrived for a load the sweep expired (T-1460): one case for people, `load_paid_after_expiry`, high, per transfer. It posts nothing and moves
 * nothing: `failed` is terminal, the payer was told, and only a person can tell "credit it" from "refund it". A case people decided reopens when the vendor
 * status changed or the read carries a payment id it has not stored (T-1467); an open one takes new ids in place. Ids and the amount only.
 */
export async function openPaidAfterExpiryCase(db: SqlClient, transfer: Transfer, loadId: string | undefined, vendorStatus: string, now: Date, paymentIds: readonly string[] = []): Promise<void> {
  await upsertPaymentCase(db, {
    kind: LOAD_PAID_AFTER_EXPIRY_CASE, dedupeKey: paidAfterExpiryKey(transfer.id), severity: 'high', now, paymentIds,
    payload: { transferId: transfer.id, loadId, amount: { minor: transfer.amount.minor.toString(), currency: transfer.amount.currency }, memberPartyId: transfer.toPartyId, payerPartyId: transfer.fromPartyId, vendorStatus, failureCode: PAGE_EXPIRED },
  });
}

/** What the approved `topup_end` (T-2381) that ended this load as `outcome` holds; nothing for a proposal that is open, rejected or expired. */
export async function approvedTopUpEnd(db: SqlClient, loadId: string, outcome: 'paid_by_hand' | 'payer_repaid'): Promise<{ approvalId: string; reference?: string; paidOn?: string } | undefined> {
  const r = await db.query<{ id: string; reference: string | null; paid_on: string | null }>(
    `select id::text as id, payload->>'reference' as reference, payload->>'paidOn' as paid_on from ops.approval_request
      where kind = 'topup_end' and status = 'approved' and payload->>'transferId' = $1 and payload->>'outcome' = $2`,
    [loadId, outcome],
  );
  const row = r.rows[0];
  return row ? { approvalId: row.id, ...(row.reference ? { reference: row.reference } : {}), ...(row.paid_on ? { paidOn: row.paid_on } : {}) } : undefined;
}

/**
 * A payment on a load that failed (other than `PAGE_EXPIRED`, `MEMBER_CLOSED`), was cancelled or reversed (T-1473): one case, `load_paid_after_failure`, high, per
 * transfer, through `upsertPaymentCase` (a decided row reopens only on a payment id it has not stored). It posts nothing and moves nothing.
 * `reason` is `journal_reversed` for a load still live that a reversed journal leaves only to fail (T-2159).
 * `repaid` is there when finance recorded that the payer has the money back (T-2394).
 */
export async function openPaidAfterFailureCase(db: SqlClient, transfer: Transfer, loadId: string | undefined, vendorStatus: string, paymentIds: readonly string[], now: Date, reason?: 'journal_reversed'): Promise<void> {
  // Such a load became `failed` in the transaction that approved its end, so only a failed one is asked about.
  const repaid = transfer.state === 'failed' ? await approvedTopUpEnd(db, transfer.id, 'payer_repaid') : undefined;
  await upsertPaymentCase(db, {
    kind: LOAD_PAID_AFTER_FAILURE_CASE, dedupeKey: paidAfterFailureKey(transfer.id), severity: 'high', now, paymentIds,
    payload: { transferId: transfer.id, loadId, amount: { minor: transfer.amount.minor.toString(), currency: transfer.amount.currency }, memberPartyId: transfer.toPartyId, payerPartyId: transfer.fromPartyId, vendorStatus, failureCode: transfer.failureCode, ...(reason ? { reason } : {}), ...(repaid ? { repaid } : {}) },
  });
}

/** The case of a payment on a load that ended unpaid (`ENDED_UNPAID`): `load_paid_after_expiry` for a page that lapsed, `load_paid_after_failure` for a load that was not found (T-2024). */
export async function openLateCase(db: SqlClient, t: Transfer, loadId: string | undefined, status: string, ids: readonly string[], now: Date): Promise<void> {
  if (t.failureCode !== NO_CHARGE_FOUND) return openPaidAfterExpiryCase(db, t, loadId, status, now, ids);
  // A vendor that lists no payments has one per load: the load's own id names it for finance.
  return openPaidAfterFailureCase(db, t, loadId, status, ids.length || !loadId ? ids : [loadId], now);
}
