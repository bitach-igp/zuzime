# RUN-03 Reconciliation break
Owner: finance on-call, with the on-call engineer · Severity: SEV2 (SEV1 if a member's balance is wrong) · Last tested: never
Alert: `recon_break` (a break over $50, or any break aged over 24 h); `balance_proof_failed` (the nightly proof found a cached balance that does not equal its postings, or system totals off zero)
Related: REQ-LED-001, REQ-LED-004; flags `payouts.nium`, `wallet.enabled`; ports `FundingPort`, `PayoutPort`, `CardIssuingPort`

## First five minutes
1. Open the case: `/admin/alerts` lists it (kind `recon_break`); the `ops.recon_break` row names the provider, the external id, the journal if any, both amounts and the reason (`missing_journal`, `missing_partner`, `amount_mismatch`, `currency_mismatch`; the nightly `refund-recon` writes `refund_unbooked`, `refund_failed_after_booking`, `refund_amount_mismatch`, `refund_unknown_at_vendor`, `refund_stuck`, `refund_unlinked` and the run case `run_errors` (refunds read without an answer, counts only) to the case payload, with the refund id and both amounts).
2. Freeze the payout queue for the affected accounts: in the admin console set the `PayoutPort` binding to `degraded` if the break is on payouts, otherwise leave payouts alone. Nothing else moves money on its own.
3. Pull the processor or partner record for the external id and put it on the case.
4. If the break is a `balance_break` from the proof, stop here and page the engineer: a cached balance that disagrees with its postings is a code problem, not a provider one.

## Resolution path
- Ours or theirs? A `missing_partner` break with a settled journal means we posted something the provider never did: find the transfer, check its webhook history in `ops.inbound_event`, and expect the provider's late record before correcting.
- A correction is a reversing journal through the approvals service (`ledger_correction`, two approvers, a reason that names the case). Never edit `ledger.*` rows; the role cannot.
- A journal of a transfer is corrected only after the transfer has ended (`settled`, `failed`, `reversed` or `cancelled`); until then the correction is refused when it is asked and when it is approved.
- A reserve or hold is corrected only once what was paid out of it is corrected, and its correction is final. After correcting a conversion's settlement, finance MUST correct its reserve next.
- A provider dispute goes through the provider's process with the case id as the reference.
- A `balance_break`: do not touch the cache in production. The fix is in code; the cache is rebuilt only by RUN-08's restore path (`rebuildBalanceCache` under `club_migrator`, money flags off).
- Close the case with the disposition and the journal id of the correction.

## An unclear FX conversion (`fx_conversion_unclear`, T-1206)
- Meaning: the FX vendor was asked to fill a conversion and it is still `submitted`. For `reserve_returned` the case opens at once and the member's reserve is no longer held. For every other reason the vendor was first asked over an hour ago and the reserve stays held until a definite vendor answer. The case itself moves no money: it failed, returned and settled nothing. `reason` says why:
  - `vendor_unanswered`: the vendor gave no definite answer to the replay. A fill may exist.
  - `unpriceable`: no member quote or party to price a settlement from. No replay can ever end it, because the sweep returns before calling the vendor: page the engineer on call.
  - `replay_failed`: the replay itself threw (a database error, or a failed post after a fill). A fill may already exist: page the engineer on call.
  - `reserve_returned`: a ledger correction returned the reserve of a conversion that was asked of the vendor. A fill may exist. It is a case of its own: an earlier case of the conversion that was still open is dismissed with a note saying it is superseded. Finance MUST read the vendor's statement before booking anything, MUST leave the case open while the transfer is `submitted`, and MUST page the engineer on call.
- Read the vendor's statement for the conversion: the payload's `transferId` names it, its `ops.fx_hedge_attempt` rows give the provider and attempt, and `hedgeAttemptId` is the highest attempt's `ops.fx_hedge_attempt` id, the `entity_id` of its vendor quote's `ops.external_ref` row (look the vendor's id up there, never copy it into the case).
- A fill, `vendor_unanswered`: do not post anything. A fill on a still-`submitted` conversion settles through the sweep's replay once the vendor answers. A `ledger_correction` (two approvers) applies only after the conversion has ended without booking that fill, for example after it was failed; posting one while it is `submitted` would book the fill twice. Never a second hedge.
- No fill: leave the case open while the transfer is `submitted`. Dismissing it then would not help: the dedupe key means no new case of the same kind of reason would open, and the conversion stays `submitted` (with its reserve held, unless the reason is `reserve_returned`). Dismiss it, with a note, only once the transfer has settled or failed.
- No case is closed automatically, except an earlier one that a `reserve_returned` case supersedes; close a case with the disposition.

## Projection break (`projection_break`, `projection_stale`, `projection_row_changed`, T-1442)
Owner: same as RUN-03 above (finance on-call, with the on-call engineer); the flag owner is Zvi · Severity: SEV3 (internal; the member's balance shown is the bank's) · Last tested: never
Alert: none of its own yet (a new alert metric is out of scope for T-1444); the cases appear in `/admin/cases`, where the console lists and filters them by kind
Related: REQ-LED-004; flags `ledger.projection`, `wallet.perDiem`; ports `MemberAccountPort`

- Meaning: `ledger.projection_*` is what the bank told us, row by row. A `projection_break` is a movement the bank shows that the listing never gave us, or a listing that disagrees with the bank's balance (payload `deltaMinor` is bank minus projected, `kind` is `per_diem` or `home`). A `projection_stale` case means the account's listing is more than 24 hours behind, so no comparison was made. A `projection_row_changed` case means the bank now lists a row we already posted with another direction, amount or time; the posted row is kept and both sets of figures are in the payload. Cases are opened only while `ledger.projection` is on.
- First five minutes:
  1. Open the case in `/admin/cases` (filter by kind) and assign it to yourself.
  2. Re-run the backfill for the account: the T-1440 backfill sweep (pending T-1440; there is no command to run until it is built).
  3. Pull the account's Crowded listing for the day through the person-run tooling, never from an agent session, and put what you find on the case.
- Reading a break: it is a difference the confirming pass did not absorb. One transient difference after a late-listed row clears on the next listing. The same `deltaMinor` every night means rows older than `PROJECTION_HISTORY_FROM`, or a movement the listing never shows (T-1442 Notes): the dedupe key keeps that to one open case.
- Resolution path:
  - The bank is right. A missing row comes from the listing: backfill again (step 2).
  - A row that changed at the bank is raised with Crowded in writing, with the case id as the reference.
  - Stale (`projection_stale`): the listing stopped moving. Check whether the nightly job and the account's backfill ran (the account's `listed_through` is in the payload); if the bank's listing is unavailable, raise it with Crowded in writing and leave the case open; once a backfill moves `listed_through` forward the next recon compares again. Do not dismiss a stale case while the listing is still behind: the same day's case would not open again.
  - Nothing in `ledger.projection_*` is edited: the role cannot. A correction to the ledger itself is a reversing journal through the approvals service (two approvers), never automatic.
  - Close the case with the disposition.
- Member message: "none" by default. A break is internal and the balance the member sees is the bank's · Channel: none. Any member-facing notice waits for the owner's answer on OTP and notifications (open question).
- Verify it is over: the next recon for the account is ok (no new `projection_break` or `projection_stale`), and the case is resolved with the disposition. Post-incident note within 2 business days only if a member's balance changed.

- Card authorization listing refused (`projection_authorization_rejected`, T-1446): a listing of a per-diem card's authorizations was refused as invalid (a currency that is not USD, or a row outside the window asked for), so that window's authorizations were not recorded; nothing was edited and no money moved. The payload holds the account id and the window (`from`, `to`). Check the card listing for that account through the person-run tooling and raise it with the bank in writing with the case id as the reference; the next hint or sweep records the authorizations once the listing is valid. Resolve the case with the disposition. The projection's card authorizations stay off (`ledger.projection.cardAuthorizations`) until the owner decides, so this case should not appear before then.
- Card authorization listing unavailable (`projection_authorization_unavailable`, T-1464): one 7-day slice of a per-diem card's authorizations could not be read from the bank in four sweep runs in a row (a day at the 6-hour cycle), while the card's other slices were read. The adapter reports a malformed row the same way as an outage, so a lone card with one bad row is the usual cause; a wider outage writes no case at all (a run that read at least 10 slices, half of them failed, is left to the provider alarm and neither counts toward nor ends a streak). The payload holds the account id, the slice's grid start (`gridStart`, the Thursday 00:00 UTC that starts the week) and `runs`. Nothing was edited and no money moved; the authorizations of that week are not refreshed until a read succeeds. Check the card listing for that account and week through the person-run tooling and raise it with the bank in writing with the case id as the reference. Resolve the case with the disposition: it does not reopen while the same run of failures goes on, and a new run of four after a good read opens a new case. The projection's card authorizations stay off (`ledger.projection.cardAuthorizations`) until the owner decides, so this case should not appear before then.
- Card authorization sweep failing (`projection_authorization_failing`, T-1468): one per-diem card's sweep failed with an error of ours (a database error or an unexpected Error on that card's rows, not a bank outage, which is the case above) in four runs in a row, a day at the 6-hour cycle. The runs counted are the account's attempted runs, so a streak may span runs that skipped it. The payload holds the account id, `runs` and `errorClass` (a DomainError code, `Error` or `unknown`; the latest failure's, never a message). A run where at least 10 cards were attempted and half or more threw is a database or deploy fault: it writes no case and counts for no streak (the job alarm covers it), and a FEATURE_OFF throw is left out of every count. Nothing was edited and no money moved. Ask engineering to read the worker log for that account's sweep; the next successful run ends the streak, and a new streak opens a new case. Resolve the case with the disposition. A market whose member-card binding fails the port check stops the API and the worker at start with a message naming the market and provider, so it never reaches this case.

## Member message
None unless a member's balance changed. If it did: "We corrected a {amount} entry on your account on {date}. Nothing is needed from you." · Channel: email

## Verify it is over
- The next nightly reconciliation shows zero breaks for the provider; the balance proof passes.
- The case is resolved in the console with the correcting journal linked.
- Post-incident note within 2 business days if a member's balance changed.
