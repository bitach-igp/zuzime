// A12 Ops queue (T-0931, REQ-ADM-005, REQ-INS-015): what the screens decide, apart from rendering. Each case kind
// in plain words; which actions a case offers by its kind, status and the admin's role; the decision note's
// bounds; and, for a suspense credit, the deposit form's prefill, so finance record it against an institution
// without retyping a figure (the API takes the same fields from the case and refuses any that differ).
// A payload may quote a remitter's text: the screens show it as text, never as a link or markup.
import { isUuidShape, money, type Money } from '@zuz/domain';
import { refundHref } from '../closure-refunds/view.ts';
import { TOPUP_ENDS_HREF } from '../loads/topup-ends.ts';
import { HELD_HREF } from '../payouts/view.ts';
import type { AdminActor, DepositRail, OpsCase, OpsCaseFilter, OpsCaseKind, OpsCaseStatus } from '../data/types.ts';

/** The queue's order: money with no owner first, then what the bank statement disagrees with, then the proofs. */
export const KINDS: readonly OpsCaseKind[] = ['suspense', 'deposit_not_on_statement', 'payout_account_mismatch',
  // T-2003: the US fee payments and funding requests a person has to check.
  'us_fee_collection', 'us_funding_failed',
  // T-2132: a closing member's refund that finance has to pay by hand.
  'closure_refund_by_hand',
  // T-2088: a collected load whose payment to the per-diem needs a person.
  'per_diem_topup_stuck',
  // T-1832: an eSIM purchase and its refund that a person has to check.
  'addon_fulfilment_unknown', 'addon_refund_closed',
  // T-1766: a fee charge and a subscription a person has to check, then the payouts older rows have.
  'platform_fee_charge_unconfirmed', 'membership_orphan_subscription', 'payout_stranded',
  // T-1907: payouts a person has to check.
  'payout_outcome_unknown', 'payout_webhook_unmatched',
  // T-1765: the load cases; the two whose decision lets the load go on come first.
  'load_credit_refused', 'load_unknown', 'load_returned_after_release', 'load_paid_twice', 'load_paid_after_expiry', 'load_paid_after_failure', 'load_member_closed', 'load_member_closed_refund_failed', 'load_member_closed_returned', 'load_account_conflict',
  'balance_break', 'system_total_break', 'unbalanced_journal', 'kyb_application', 'subaccount_owner_failed', 'subaccount_quota_full', 'card_dispute', 'apple_revoke_failed', 'fx_rate_deviation', 'fx_conversion_unclear',
  'per_diem_move_stuck', 'per_diem_move_resume_blocked', 'per_diem_credit_stuck', 'allowance_rail_conflict', 'allowance_resume_blocked', 'allowance_payment_conflict', 'allowance_late_leg', 'perdiem_owner_rejected',
  'per_diem_open_unconfirmed', 'per_diem_closure_blocked',
  // T-1444: the projection's cases, after the money paths' own.
  'projection_break', 'projection_stale', 'projection_row_changed',
  // T-1446: a card-authorization listing the projection refused.
  'projection_authorization_rejected',
  // T-1464: a card slice the provider keeps failing.
  'projection_authorization_unavailable',
  // T-1468: a card whose sweep keeps erroring outright.
  'projection_authorization_failing',
];
export const STATUSES: readonly OpsCaseStatus[] = ['open', 'investigating', 'resolved', 'dismissed'];

export const KIND_WORDS: Record<OpsCaseKind, { label: string; hint: string }> = {
  suspense: { label: 'Money in, owner unknown', hint: 'A bank credit no institution could be matched to. Record it against the right institution, or dismiss it once the money went back to the sender.' },
  deposit_not_on_statement: { label: 'Deposit not on the statement', hint: 'Finance recorded a deposit the bank statement does not show: a typo, or money that never came.' },
  payout_account_mismatch: { label: 'Payout account changed', hint: 'The bank account a payout went to is not the one on file.' },
  us_fee_collection: { label: 'US fee payment to check', hint: "A payment or a payment page of a US fee does not match the fee; the reason in the payload says how. amount_mismatch: the payment is not the amount owed, and it did not mark the fee paid. paid_twice: the fee was already paid, from a Zuz wallet or at the provider; first check that the earlier payment still stands, because after one that was returned or refunded this payment is the fee's own and is kept. refunded: the payment was given back, and the fee keeps its status. returned: the money of a recorded payment went back, and the fee keeps its status; look for another payment of the fee that stands. If there is none and the fee is not waived, the money is still owed: keep this case open and assigned, and have the institution's finance staff agree with the member how it is paid. Do not bill it again from the console, which bills every active member. A later payment on the fee's own page counts for the fee and opens no fee case; then close this case with that note. paid_after_return: the provider lists a returned or refunded payment as paid again; check there which it is. paid_after_waive: a payment came for a waived fee. recorded_for_another_fee: the payment is already recorded for another fee, so the fee named now was not marked paid and nothing was recorded for it; the payload names both fees. Compare the payment at the provider with both fees and settle it by hand. page_unclear: the pages the provider lists do not show which one is this fee's, so that request gave no page address; a page named here can be the fee's own. page_not_linked: a page could not be linked to this fee, and its address was not given. Compare the fee with the payment and the payment pages at the provider; an extra or late payment is refunded there by the institution's finance staff. Read RUN-09. Resolving and dismissing only close this review: no payment page is made and no fee is marked paid or due. The same fee or payment with the same reason is not reopened, so decide it only once it is settled." },
  us_funding_failed: { label: 'US funding request to check', hint: 'A US funding request did not go through; the reason in the payload says how. send_unknown: the bank may or may not hold the payment, and Zuz does not send it again. rejected: the bank rejected the transfer. returned: the transfer came back. With _after_posting, the deposit had already posted to the master account, and this case takes nothing back. Any other code: the request failed when it was sent. Whatever the reason, first look for a deposit of this amount in the master account: a posted deposit whose money went back needs a ledger correction. Read the payment at the bank before anything is sent again: a new request needs a new quote and a second approver. Read RUN-09. Resolving and dismissing only close this review: nothing is sent, and the request keeps its status. The same request with the same reason is not reopened, so decide it only once the money is accounted for.' },
  payout_stranded: { label: 'Payout the bank did not take', hint: 'The bank did not take a payout in 30 minutes, and it was failed and reversed. Only older rows have this case. Before you decide, check by the transfer id in the payload that the payout shows failed and its journal is reversed; read RUN-01. Resolving and dismissing only close this review: nothing is sent or posted. The case is not reopened.' },
  platform_fee_charge_unconfirmed: { label: 'Fee charge not confirmed', hint: "The outcome of a monthly fee charge was not confirmed; the reason in the payload says how. window_expired: the attempt was too old to ask about again. charge_ref_mismatch: the provider answered with another charge than the one recorded, so there may be two. gates_failed: an unanswered attempt could no longer be repeated. amount_mismatch: the provider answered with another amount. Before you decide, look the charge up at the provider and agree with finance whether money moved and what is owed or returned. Resolving and dismissing only close this review: nothing is refunded, the attempt's outcome stays final, and deciding never charges again. The case is not reopened for the same attempt, so decide it only once finance has accounted for the charge." },
  membership_orphan_subscription: { label: 'Subscription with no membership', hint: 'A subscription was made at the billing provider for a request that got no membership here, and ending it failed, so it may keep charging. Before you decide, look it up at the billing provider by the subscription id in the payload (subscriptionId); the payload also names the member (memberPartyId). If it is still active, end it there, and agree with finance about anything charged. Resolving and dismissing only close this review: nothing is cancelled or refunded. The case is not reopened for the same subscription, so decide it only once the subscription is ended.' },
  fx_rate_deviation: { label: 'Rate offer refused', hint: 'The rate feed offered a rate too far from the active one, so it was refused; the active rate stands until it lapses. Before you decide, compare the offered and the active rate in the payload with the market. If the market did move, finance proposes a manual rate. Resolving and dismissing only close this review: no rate changes. While the feed keeps offering a refused rate, the next refused offer reopens it.' },
  subaccount_quota_full: { label: 'Sub-account limit reached', hint: "The provider's limit of member sub-accounts is reached, so new members cannot open one; the payload counts the refusals. Before you decide, check with the provider that the limit was raised, or ask for that. Resolving and dismissing only close this review: no limit is changed and no account is opened. The next refusal while the quota is full reopens it." },
  apple_revoke_failed: { label: 'Apple sign-in link not ended', hint: 'Apple did not confirm that a sign-in link was ended. Before you decide, read the failure code in the payload. REVOKE_PENDING: no answer is recorded yet, and the case closes by itself if Apple confirms. For any other code, ask engineering whether Apple can be reached; the person can also stop using Apple for Zuz in their Apple account settings. Resolving and dismissing only close this review: deciding asks Apple nothing. The case is not reopened for the same link.' },
  balance_break: { label: 'Balance does not add up', hint: "An account's balance differs from the sum of its postings." },
  system_total_break: { label: 'Books do not balance', hint: 'The ledger as a whole does not sum to zero in a currency.' },
  unbalanced_journal: { label: 'Unbalanced journal', hint: 'A journal whose postings do not sum to zero.' },
  kyb_application: { label: 'Organisation applied', hint: 'A self-serve application waits for KYB review. Run the checks and decide on the institution\'s KYB page, then resolve this case.' },
  card_dispute: { label: 'Card dispute', hint: "The card network opened a dispute on a cleared purchase. No money has moved. The case records the outcome (won or lost); to correct the member's balance, finance proposes a correction of the clearing journal in the payload." },
  fx_conversion_unclear: { label: 'FX conversion unclear', hint: "A conversion asked of the vendor has not ended. The case says why, and whether the member's reserve is held or was returned by a ledger correction. See RUN-03." },
  per_diem_move_stuck: { label: 'Per-diem move stuck', hint: "A student's per-diem payment to another student could not finish by itself: a leg was refused, held, or unanswered for a day. No staff action can clear a held leg yet. Check the legs in the payload with finance; resolve only once the sender has the money back or the recipient has it. Resolving moves no money. While a leg is still held, the move comes back as a resume case." },
  per_diem_move_resume_blocked: { label: 'Per-diem move needs a person', hint: "The job that finishes per-diem moves cannot finish this one; the payload says why (a held leg, a move older than 30 days, or a record it cannot read). No staff action can clear a held leg yet. Resolving only records that you looked: while the move is still blocked, this case reopens on the job's next run, until the move is 37 days old. Resolve it once the sender or the recipient has the money." },
  per_diem_credit_stuck: { label: 'Allowance to a per-diem stuck', hint: "An allowance payment from the institution's home account to a student's per-diem did not finish: the bank has not answered for a day, refused it in a way a retry cannot fix, or staff hold it. It is never sent again under a new key. Check it with finance; resolve once it has settled or been refused. Resolving moves no money, and the student cannot close their Zuz account until the payment has ended." },
  allowance_rail_conflict: { label: 'Allowance key used on the ledger', hint: "An allowance payment's key was already used by a payment on the Zuz ledger that has not settled, so nothing was sent to the bank and this student's payment is recorded failed. Settle or reverse the ledger payment in the payload, then resolve. Resolving does not pay the student." },
  allowance_resume_blocked: { label: 'Allowance payment cannot finish', hint: 'The job that finishes pending allowance payments cannot drive this one; the payload names the refusal. The payment stays pending and the run stays open. Fix the cause with finance, and resolve only once the payment is no longer pending: this case is not opened again for the same payment, so resolving it early hides it.' },
  allowance_payment_conflict: { label: 'Allowance key reused', hint: "An allowance payment's key was used before with a different student or amount, so nothing was sent and this payment is recorded failed. Find the payment that owns the key with finance, then resolve. Resolving pays no one." },
  allowance_late_leg: { label: 'Allowance paid after its run closed', hint: "A payment reached the bank after its allowance run had closed, or the sweep found a payment with no record. Finance reconciles the run's totals with the bank, then resolves. For a payment the sweep could not record, resolving hands it back to the sweep: it may then record the payment as pending, and the allowance job may send it to the bank under its original key. Resolving or dismissing both do this, so decide such a case only once finance agrees the student should be paid." },
  perdiem_owner_rejected: { label: 'Per-diem owner details refused', hint: 'The bank refused the account owner details a student gave, so no per-diem account was opened for them. There is no way yet to send corrected details. Tell the student their per-diem is not available for now, then resolve this case. Resolving opens nothing.' },
  per_diem_open_unconfirmed: { label: 'Per-diem open unconfirmed', hint: "Zuz asked the bank to open a student's per-diem account and never got the answer, so the student cannot close their Zuz account. First ask finance to retry the open: that settles it if the bank answers. Ask the bank only once this case shows: Zuz refuses an absent decision until the last bank call for the attempt has had time to settle. Resolve this case only after the bank confirms no account exists for this student; that records it and lets the closure go ahead. Otherwise dismiss it: the closure stays blocked." },
  per_diem_closure_blocked: { label: 'Closure waiting on a per-diem', hint: "A member asked to close their account while a per-diem account of theirs is open at the bank or money to or from it is unresolved. Close the per-diem at the bank or finish the money; the member's next try then closes. Resolving this case changes nothing by itself." },
  per_diem_topup_stuck: { label: 'Per-diem top-up stuck', hint: "A member's load was collected, but its top-up, the payment from the institution's home account to the member's per-diem, needs a person. The payload gives the reason (why), the load and the attempt; at the bank an attempt has the memo topup:{loadId}:{attempt}. Resolving lets Zuz send a new attempt after a refusal, so fix the cause first. Read the bank before resolving an attempt that is pending or unanswered: such an attempt is never replaced, and Zuz goes on with that same one, unless the load's payment came back, when it asks for nothing more. Dismissing sends none: no new attempt, and an unanswered one is not asked for again. Dismiss before anyone pays by hand, because until then Zuz may still send the payment; then read the bank again, and pay only if it shows no payment for this load, made or pending. A resolved case is reopened while the top-up is still stuck; a dismissed one never is, and the load stays pending. A dismissed load is ended on the per-diem loads page, by two finance members: read the bank first. Deciding posts nothing in the books." },
  projection_break: { label: 'Projection break', hint: "The bank's balance for an account differs from the sum of the rows the bank has listed to us: a movement the listing never gave us, or a listing that disagrees with the balance. The bank is right. Re-run the backfill for the account and read RUN-03. Nothing in the projection is edited, and the member sees the bank's balance." },
  projection_stale: { label: 'Projection listing behind', hint: "The bank's listing for an account is more than a day behind, so it was not compared with the balance. Check the account's listing and re-run the backfill; read RUN-03. No member action is needed." },
  projection_row_changed: { label: 'Bank row changed', hint: 'The bank now lists a row we already recorded with another direction, amount or time. The recorded row is kept; the listed figures are in the payload. Raise it with the bank in writing, then resolve; read RUN-03.' },
  projection_authorization_rejected: { label: 'Card authorization listing refused', hint: 'A listing of a per-diem card\'s authorizations was refused as invalid (a currency that is not USD, or a row outside the window asked for), so the authorizations of that window were not recorded. Nothing was edited and no money moved. The window is in the payload; check the card listing for that account and raise it with the bank in writing; read RUN-03.' },
  projection_authorization_unavailable: { label: 'Card authorization listing unavailable', hint: "One week of a per-diem card's authorizations could not be read from the bank for four sweep runs in a row (a day), while the other weeks were read, so a malformed row at the bank is likelier than an outage. The week is in the payload. Nothing was edited and no money moved; the member's balance is the bank's. Check the card listing for that account and raise it with the bank in writing; read RUN-03. Resolving does not reopen it while the same run of failures goes on; a new one after a good read opens a new case." },
  projection_authorization_failing: { label: 'Card authorization sweep failing', hint: "One per-diem card's authorization sweep failed with an error of ours (not a bank outage) in four runs in a row, a day. The error class is in the payload, never a message. Nothing was edited and no money moved; the member's balance is the bank's. Ask engineering to read the worker log for that account; read RUN-03. A run where half the cards failed is left to the job alarm and writes no case.", },
  payout_outcome_unknown: { label: 'Payout outcome unknown', hint: "A payout did not come to its end by itself; the reason in the payload says how. stopped: it keeps failing with an error of ours, and the engineer looks into it with the transfer's id. Any other reason: the bank may have the payout and it is not sent again, so ask the bank by the reference in the payload when there is one, and else by the payout's key. The payload names the transfer (transferId). Finance ends a held payout on the held payouts page, with the bank’s answer in writing: ask the bank named in this case by the payout’s key or its reference. Follow the held-payout steps in RUN-01. Money that was set aside stays set aside. With byHand in the payload, the payout was ended by hand and the bank now answers otherwise: do not close the case on the payout's status; escalate to finance and the engineer and keep it open. Otherwise keep the case open until the payout reads settled, failed or cancelled. Resolving moves no money." },
  payout_webhook_unmatched: { label: 'Payout message to check', hint: 'The bank sent a status for a payout that could not be applied; the reason in the payload says how. no_reference: no payout of ours answers it. unknown_to_provider: it names a payout the bank does not know. paid_after_ended: it says paid for a payout that ended another way. failed_after_settled: it says failed for a payout already paid. The payout stays paid and nothing is returned by itself: ask the bank whether the money reached the payee or came back, and if it came back, agree the correction with finance and keep the case open until it is made. The payload gives what is known: the transfer (transferId), the bank\'s payout (payoutId) and the message (eventId). Check the payload against the bank; read RUN-01. Resolving moves no money.' },
  load_credit_refused: { label: 'Load credit refused', hint: "A member's load is paid, but the credit to the member's wallet account at the provider was refused, or that account is missing or not open, so the load waits and nothing is posted. Read the reason code in the payload and fix its cause with RUN-12 before you decide. For VALIDATION_FAILED or UNKNOWN_LOAD the same request would only be sent again: ask engineering first. Resolving and dismissing do the same thing: the load goes on, and its next check tries the credit again under a new key, as long as the payment still reads succeeded and the member's Zuz account is open. The member is credited only if the provider agrees; another refusal reopens this case (NOT_SUCCEEDED only after three in a row). A load that has failed meanwhile stays failed." },
  load_unknown: { label: 'Held load unknown at the provider', hint: 'The provider answered that it does not know a load we hold, so the money stays on hold and is not released. Look the load up at the provider by the load id in the payload, and decide only once the provider can find it. Resolving and dismissing do the same thing: the load goes on, and the provider is asked again, at the latest when the hold date has come. If the provider still does not know the load, this case reopens; if it says the load failed, the hold is reversed; otherwise the load is released on its hold date, after the usual checks. A load that has failed meanwhile stays failed.' },
  load_returned_after_release: { label: 'Load and credit disagree', hint: "A load did not stand, and the member's wallet or per-diem was credited for it or may have been. Read the failure code in the payload first. MEMBER_CLOSED: when this case opened the provider had reported no return; the load was refused because the member's Zuz account is closed, after a credit had begun. The load then has a second case, Load for a closed member. Any other code: the provider reported the payment failed, returned, refunded or cancelled. The stage says how far the credit was: after_release, the load was credited in our books, and this case takes nothing back from the wallet; before_journal, a credit had begun at the provider and the load was not credited in our books; after_topup, the load's payment to the member's per-diem was sent or may have been, no Zuz wallet was credited, and this case takes nothing back from the per-diem; Zuz asks the bank for no further payment for that load, and while the bank has not said how the payment ended the load stays pending, so look at the bank for the memo that starts with topup: and the payload's transfer id. A dismissed load is ended on the per-diem loads page, by two finance members: read the bank first. So is a pending load whose payment came back. This case is not updated by what happens later. Before anyone repays the payer, check at the provider whether the member's wallet or per-diem has the money, and check the load's other cases, what suspense holds for it now, and whether the payer was already repaid by a return or by our own refund. Agree any correction with finance. Resolving and dismissing only close this review: no money moves and no wallet is debited. A later report that a credited load was returned reopens it." },
  load_paid_twice: { label: 'Load paid more than once', hint: 'The provider lists more than one payment for one load. The load is credited once at most, so the other payments are surplus. Compare the payment ids in the payload with the provider, and agree with finance whether the surplus is refunded or credited. Resolving and dismissing only close this review: nothing is refunded or credited. A payment id not seen before reopens it.' },
  load_paid_after_expiry: { label: 'Payment after the page expired', hint: 'A load failed because its payment page expired, and the provider then showed a payment for it. The load stays failed and no wallet is credited. Check the payment and its status at the provider (some are still being processed), and agree with finance whether it is refunded or credited. Resolving and dismissing only close this review: nothing is refunded or credited. A later check that finds a payment id not seen before, or the payment in another paid status, reopens it.' },
  load_paid_after_failure: { label: 'Payment on an ended load or a reversed journal', hint: "A payment shows at the provider for a load that had failed, or was cancelled or reversed, or for a load still open with a reversed journal (the payload's reason is journal_reversed). Nothing more is posted or credited for it. A load still open fails if the provider later reports the payment failed; until then it stays open, and deciding this case does not end it. A payload with repaid means finance recorded that the payer has the money back: check that before anything is refunded, so that it is not paid twice. Before anything is refunded or credited, check the load's journals and the member's wallet, compare the payment ids in the payload with the provider, and agree with finance. Resolving and dismissing only close this review: nothing is refunded or credited. A payment id not seen before reopens it." },
  load_member_closed: { label: 'Load for a closed member', hint: 'A load was for a member whose Zuz account is closed, so it was refused and its amount was booked to suspense instead of the wallet. The stage in the payload is the one when this case opened: after_credit, the provider may already have credited the member, so no refund was asked for; awaiting_vendor, the provider still held the payment, and the load is checked again; refund, a refund was asked for. Check with finance where the money is now. Resolving and dismissing only close this review: no money moves, and a refund under way is not stopped. This case is not reopened for the same load, so decide it only once finance has accounted for the amount in suspense.' },
  load_member_closed_refund_failed: { label: 'Closed member refund not done', hint: "The refund of a closed member's load was refused, could not be read, or had no final answer after 24 hours (REFUND_UNCONFIRMED). A payload with load_moved says instead that the load had already ended another way. Check the refund at the provider and what suspense holds for the load, and agree the next step with finance. Resolving and dismissing only close this review: no refund is sent, and a refund the provider has not answered is still followed. A new refusal reopens it, and so does a return reported before the load had ended, if our refund had failed by then; any other return has a case of its own. A refund that only stays unconfirmed does not reopen it." },
  load_member_closed_returned: { label: 'Closed member load returned', hint: 'The provider reported the payment returned or failed on a load refused for a closed member. The refund state in the payload is where our own refund stood at that report: if it was submitted or settled, the payer may get the money twice. Compare the return and the refund at the provider, with finance. Resolving and dismissing only close this review: no journal is reversed and no refund is cancelled. A new report of a return reopens it; a report that only confirms our own refund does not.' },
  load_account_conflict: { label: 'Funding account conflict', hint: "The provider would not set up a payer's funding account because the details conflict with what it holds. The code in the payload says how: DUPLICATE_MOBILE, the mobile number belongs to another contact; PARTY_CONFLICT or IDEMPOTENCY_CONFLICT, the same person was sent before with different details. The person's loads through the payment page are refused while the conflict stands. Correct the account link with the provider. Resolving and dismissing only close this review and correct nothing. This case is not reopened for the same person, even if a later try is refused, so decide it only once the account link is corrected." },
  subaccount_owner_failed: { label: 'Member owner refused', hint: 'The vendor refused a member sub-account owner, so loads to it wait uncredited. Fix or re-invite the owner at the vendor, then resolve this case: that lets the loads be credited. Dismissing keeps them blocked and the case reopens when the next load is blocked.' },
  addon_fulfilment_unknown: { label: 'Travel eSIM purchase, outcome unknown', hint: "An eSIM purchase has no known answer. Check the vendor's own order list for the description addon:{orderId}:0, with the order id of this case, then settle the order. Do not buy again." },
  closure_refund_by_hand: { label: 'Closure refund to pay by hand', hint: "The funding provider cannot make this refund of a member who is closing their account, so finance has to pay it by hand. The payload names the refund, the load and the member, the amount in the member's purse (amount) and the amount in the currency the load was paid in (sourceAmount). The amount stays set aside, the member cannot spend it, and the account stays open until the refund has ended. Zuz does not send this refund to the funding provider again, also if the provider can make refunds later. If the case says the provider has this refund too, check it at the provider before anything is paid: Zuz goes on reading it there, and books it if the provider completes it. The case cannot be resolved or dismissed while the refund is open. Open the refund from the case to propose what happened, and read RUN-17 before anything is paid." },
  addon_refund_closed: { label: 'Travel eSIM refund, closed account', hint: "The member's account is closed, so the refund was not posted. Finance decides with the member." },
};

export const STATUS_WORDS: Record<OpsCaseStatus, string> = { open: 'Open', investigating: 'Being worked', resolved: 'Resolved', dismissed: 'Dismissed' };

/** The hint of the case of a membership request that got no answer (T-2162). The same kind's other cases keep the kind's own hint. */
const UNCONFIRMED_HINT = 'The billing provider never confirmed the subscription of a membership request, and the time to send it again has passed, so the request still holds the member. The payload names the membership (membershipId), the member (memberPartyId) and the customer to look up at the billing provider, that of the payer (funderPartyId). Resolving, by finance or an admin, reads that customer\'s subscriptions there: with none for this request, the request ends, so the member can be given a membership and the invite cancelled or accepted again; with one, it is linked and the membership is active. With more than one, or no answer, the case stays open, and so it does while the customer has a live one that no membership accounts for: end the ones that should not be there at the provider, then resolve again. In the first half hour after the case opens, resolving is refused: a call to the provider may still be on its way. Nothing is refunded. This case is only resolved: it cannot be dismissed.';
const isUnconfirmed = (c: OpsCase): boolean => c.kind === 'membership_orphan_subscription' && c.payload['reason'] === 'REQUEST_UNCONFIRMED';
/** What to do with this case, in words. */
export const hintOf = (c: OpsCase): string => (isUnconfirmed(c) ? UNCONFIRMED_HINT : KIND_WORDS[c.kind].hint);

/** The page a case is worked on, for a kind that has one: a refund to pay by hand is settled on the refund (T-2135), a held payout on the held payouts page (T-2165), a stuck per-diem load on the per-diem loads page (T-2392). */
export function caseLink(c: OpsCase): { href: string; words: string } | undefined {
  if (c.kind === 'payout_outcome_unknown') return { href: HELD_HREF, words: 'Open the held payouts' };
  if (c.kind === 'per_diem_topup_stuck' || c.kind === 'load_returned_after_release') return { href: TOPUP_ENDS_HREF, words: 'Open the per-diem loads' };
  const id = c.payload['transferId'];
  return c.kind === 'closure_refund_by_hand' && typeof id === 'string' && isUuidShape(id) ? { href: refundHref(id), words: 'Open the refund' } : undefined;
}

/** Why the bank feed could not place a credit (T-0618), in words. */
const REASON_WORDS: Record<string, string> = {
  no_reference: 'The transfer quotes no payment reference.',
  ambiguous_reference: 'The transfer quotes more than one payment reference.',
  unknown_reference: 'The payment reference matches no institution.',
  rail_currency: 'The currency is not one this rail carries.',
  amount_differs: 'A deposit recorded by hand for this line has a different amount.',
  kyb_blocked: "The institution's KYB does not allow deposits yet.",
  reserve_returned: 'The amount set aside for this conversion was returned by a ledger correction, and the conversion has not ended. Finance ends it below with what the vendor\'s statement shows.',
  settlement_reversed: 'The settlement of this conversion was reversed and its amount is still set aside, so nothing moves by itself. With a ledger correction, correct the reserve journal named below; the conversion then comes back as a returned reserve, which finance ends.',
  filled_after_end: 'This conversion ended as not converted and the vendor filled it. Nothing is booked for the fill: settle the position with the vendor.',
};
export const reasonWords = (reason: unknown): string | undefined => (typeof reason === 'string' ? REASON_WORDS[reason] : undefined);

/** The vendor's fill as a conversion's case carries it (T-1970); anything else is not one. */
export interface KnownFill {
  total: Money;
  rate: string;
}
export function knownFill(v: unknown): KnownFill | undefined {
  const f = v as { total?: { minor?: unknown; currency?: unknown }; rate?: unknown } | null | undefined;
  const { minor, currency } = f?.total ?? {};
  if (typeof minor !== 'string' || !/^\d+$/.test(minor) || (currency !== 'ILS' && currency !== 'USD') || typeof f?.rate !== 'string') return undefined;
  return { total: money(BigInt(minor), currency), rate: f.rate };
}

const isWorker = (actor: AdminActor): boolean => actor.roles.includes('ops') || actor.roles.includes('finance');
const isOpen = (c: OpsCase): boolean => c.status === 'open' || c.status === 'investigating';

export interface CaseActions {
  assign: boolean;
  resolve: boolean;
  dismiss: boolean;
  /** Record the suspense credit as a deposit: Zuz finance only, as T-0614. */
  record: boolean;
}

/** Support reads and acts on nothing; a decided case offers nothing; a suspense credit resolves only through its deposit. */
export function actionsFor(c: OpsCase, actor: AdminActor): CaseActions {
  if (!isOpen(c) || !isWorker(actor)) return { assign: false, resolve: false, dismiss: false, record: false };
  // T-2162: resolving an unanswered membership request is finance's or an admin's.
  const resolve = c.kind !== 'suspense' && (!isUnconfirmed(c) || actor.roles.includes('finance') || actor.roles.includes('admin'));
  // T-2259: and its case is only resolved.
  return { assign: c.assignedTo !== actor.subject, resolve, dismiss: !isUnconfirmed(c), record: c.kind === 'suspense' && actor.roles.includes('finance') && depositPrefill(c) !== undefined };
}

/** What the page says of an open case that offers this person no decision. */
export const noDecisionWords = (c: OpsCase, actor: AdminActor): string => (isUnconfirmed(c) && isWorker(actor) ? 'Finance or an admin resolves this case.' : 'Only Zuz ops or finance work cases.');

export const NOTE_MAX = 500;
/** The decision's note: required, up to 500 characters once trimmed. */
export function parseNote(text: string | undefined): { ok: true; note: string } | { ok: false; problem: 'note_missing' | 'note_too_long' } {
  const note = (text ?? '').trim();
  if (!note) return { ok: false, problem: 'note_missing' };
  if (note.length > NOTE_MAX) return { ok: false, problem: 'note_too_long' };
  return { ok: true, note };
}

export interface DepositPrefill {
  caseId: string;
  amount: Money;
  rail: DepositRail;
  bankReference: string;
  valueDate: string;
  /** The remitter's own words, for finance to read: data, never instructions. */
  remitterReference?: string | undefined;
  /** The institution the feed matched, when it matched one (a KYB block or an amount that differs). */
  institutionId?: string | undefined;
}

const RAIL_SET = new Set<string>(['masav', 'wire', 'ach']);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** A suspense case's credit as the deposit form's fields; undefined for any other case, or a payload that is not a credit. */
export function depositPrefill(c: OpsCase): DepositPrefill | undefined {
  if (c.kind !== 'suspense') return undefined;
  const p = c.payload;
  const amount = p['amount'] as { minor?: unknown; currency?: unknown } | undefined;
  const rail = str(p['rail']);
  const bankReference = str(p['bankReference']);
  const valueDate = str(p['valueDate']);
  if (!rail || !RAIL_SET.has(rail) || !bankReference || !valueDate || !/^\d{4}-\d{2}-\d{2}$/.test(valueDate)) return undefined;
  if (typeof amount?.minor !== 'string' || !/^\d+$/.test(amount.minor) || (amount.currency !== 'ILS' && amount.currency !== 'USD')) return undefined;
  const remitterReference = str(p['remitterReference']);
  const institutionId = str(p['institutionId']);
  return { caseId: c.id, amount: money(BigInt(amount.minor), amount.currency), rail: rail as DepositRail, bankReference, valueDate, ...(remitterReference ? { remitterReference } : {}), ...(institutionId ? { institutionId } : {}) };
}

/** The queue as the screen shows it: one group per kind that has cases, in the queue's order. */
export const groupByKind = (cases: readonly OpsCase[]): { kind: OpsCaseKind; cases: OpsCase[] }[] => KINDS.map((kind) => ({ kind, cases: cases.filter((c) => c.kind === kind) })).filter((g) => g.cases.length > 0);

/** The filter from the page's query; anything unknown is ignored, so a hand-edited URL widens the list rather than failing. */
export function filterFrom(q: { kind?: string | undefined; status?: string | undefined; mine?: string | undefined }): OpsCaseFilter {
  const kind = KINDS.find((k) => k === q.kind);
  const status = STATUSES.find((s) => s === q.status);
  return { ...(kind ? { kind } : {}), ...(status ? { status } : {}), ...(q.mine === '1' ? { mine: true } : {}) };
}

/** The case page's outcome banner, carried back on the redirect. */
export function doneWords(done: string | undefined): string | undefined {
  switch (done) {
    case 'assign':
      return 'Assigned to you.';
    case 'resolved':
      return 'Resolved.';
    case 'dismissed':
      return 'Dismissed.';
    case 'fx_asked':
      return 'Asked. Two other finance people approve it; the second approval ends the conversion.';
    case 'fx_approved':
      return 'Approved. One more finance person has to approve.';
    case 'fx_ended':
      return 'The conversion has ended and this case is resolved.';
    case 'fx_rejected':
      return 'The request is turned down. Nothing changed.';
    case 'recorded':
      return 'Recorded as a deposit. A different finance member approves it; when it posts, this case resolves.';
    default:
      return undefined;
  }
}

/** What every refused resolution of an unanswered membership request ends with (T-2221). */
const STILL_OPEN = 'The case is still open and nothing changed. It can only be resolved, not dismissed.';

/** A refusal, carried back on the redirect, in words. `c` is the case on the page. */
export function errorWords(code: string | undefined, c?: OpsCase): string | undefined {
  // T-2221: the words of a refused decision are true of an unanswered membership request whose case is still open, and of nothing else.
  const stillHeld = c !== undefined && isUnconfirmed(c) && isOpen(c);
  switch (code) {
    case undefined:
      return undefined;
    case 'request_settling':
      return stillHeld ? `A call to the billing provider for this request may still be on its way. Resolve it again a little later. ${STILL_OPEN}` : errorWords('CONFLICT');
    case 'unaccounted_subscription':
      return stillHeld
        ? `The billing provider holds a live subscription of this customer that carries no requestKey in its metadata and that no membership accounts for. Look up the customer of the payer (funderPartyId) there, end only what should not be there among those with no requestKey, then resolve again. A subscription that carries a requestKey may belong to this request or to another open one: do not end it for lacking a membership. ${STILL_OPEN}`
        : errorWords('CONFLICT');
    case 'more_than_one_subscription':
      return stillHeld
        ? `The billing provider holds more than one live subscription for this request: they carry the same requestKey in their metadata. Look up the customer of the payer (funderPartyId) there, end only the ones of these that should not be there, then resolve again. A subscription with another requestKey may belong to another open request: do not end it for lacking a membership. ${STILL_OPEN}`
        : errorWords('CONFLICT');
    case 'request_resolve_only':
      return stillHeld ? STILL_OPEN : errorWords('CONFLICT');
    case 'resolve_UNAVAILABLE':
      return stillHeld ? `The billing provider could not be read. Try again. ${STILL_OPEN}` : errorWords('UNAVAILABLE');
    case 'resolve_FORBIDDEN':
      return stillHeld ? `Finance or an admin resolves this case. ${STILL_OPEN}` : errorWords('FORBIDDEN');
    case 'fx_missing':
      return 'Say what the statement shows, its reference and why. Nothing was sent.';
    case 'fx_CONFLICT':
      return 'Nothing changed: the conversion has ended, its reserve is still held, or this request was already decided. Reload before acting again.';
    case 'fx_fill_known':
      return 'Nothing changed: the vendor’s answer on record is a fill, so this cannot be ended as “no fill”.';
    case 'fx_settlement_in_force':
      return 'Nothing changed: the member holds both amounts, the settlement and what was set aside. Correct the settlement journal first, with a ledger correction, once the sweep has ended the conversion with it. This case stays open.';
    case 'fx_FORBIDDEN':
      return 'Only finance ends a conversion, and someone other than the person who asked approves it.';
    case 'fx_SAME_APPROVER':
      return 'You already decided this request.';
    case 'fx_INVALID':
      return 'The API refused what was typed. Nothing changed.';
    case 'fx_NOT_FOUND':
      return 'There is no such conversion or request.';
    case 'fx_UNAVAILABLE':
      return 'No clear answer: it may or may not have been recorded. Reload and read the list before acting again.';
    case 'note_missing':
      return 'Say why in the note.';
    case 'note_too_long':
      return `Keep the note to ${NOTE_MAX} characters.`;
    case 'institution':
      return 'Choose the institution the money belongs to.';
    case 'case_changed':
      return 'This case changed since you opened it, so nothing was decided. This is the case as it is now: read it again, then decide.';
    case 'version_missing':
      return 'This page was out of date. Nothing changed; read the case again, then decide.';
    case 'CONFLICT':
      return 'This case was decided a moment ago, or this credit is already recorded as a deposit. Reload before acting again.';
    case 'FORBIDDEN':
    case 'SAME_APPROVER':
      return 'Only Zuz ops or finance work cases; only finance record a deposit.';
    case 'INVALID':
      return 'The API refused it: a suspense credit is resolved by recording it against an institution, or dismissed, and a closure refund case is decided only once its refund has ended.';
    case 'NOT_FOUND':
      return 'That case or institution no longer exists.';
    case 'UNAVAILABLE':
      return 'Deposits are not switched on, or the API is unavailable. Nothing changed.';
    default:
      return 'Something went wrong. Nothing changed; try again.';
  }
}
