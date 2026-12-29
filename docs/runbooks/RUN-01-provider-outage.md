# RUN-01 Provider outage
Owner: on-call engineer · Severity: SEV2 (SEV1 if cards or loads are down for many members) · Last tested: never
Alert: `port_contract_check_failed` (nightly contract suite red against the sandbox or live adapter) or `port_error_rate` over 5% for 5 minutes on any port
Related: REQ-LED-003, REQ-WAL-002, REQ-PO-002; flags `wallet.enabled`, `card.virtual`, `p2p.enabled`, `fx.enabled`, `payouts.nium`, `esim.airalo`; ports `FundingPort`, `CardIssuingPort`, `FxPort`, `PayoutPort`, `KycPort`, `EsimPort`

## First five minutes
1. Confirm the outage on the provider's status page and in our error-rate panel. One port, or several? One market, or both?
2. Flip the capability to degraded with banner copy: in the admin console, Providers & Flags, set the port's binding to `degraded` (`listAdminBindings` shows the current binding). The app shows the feature-off state with the banner text; members see nothing broken.
3. Pause the dependent workflows: the worker sweeps for that port (`LoadWorkflow.sweep`, `PayoutWorkflow.sweep`, `SendWorkflow.sweep`) stop advancing; in-flight transfers stay `submitted` and are safe to retry.
4. Tell `#incidents`: the RUN, the port, the scope, who is driving. Tell the bank contact if cards or loads are affected.

## Resolution path
- Watch the retry queue drain on recovery: `submitted` transfers with the same idempotency key replay through the port; nothing posts twice (REQ-LED-003).
- Run the reconciliation job for the affected provider once the provider is back (`ReconJob`); every break opens an `ops.case` of kind `recon_break`.
- Money corrections, if any, are reversing journals with two-person approval. Never edit `ledger.*` rows.
- Flip the binding back from `degraded` in the order Tab 1 lists; a money binding needs two admins (REQ-ADM-002).
- Post-incident note within 2 business days.

## Held payouts
The payout sweep runs every minute and finishes what stopped (T-2005). By itself it:
- goes on with a payout whose request or run stopped, once it has not changed for 5 minutes. A payout with no money set aside (a member's, or an institution's whose requester's approval was not recorded) goes on for 24 hours, then fails and the member is told. An institution's with no requester recorded does not go on: with no money set aside it fails after the same 24 hours, and with money set aside it gets a `not_allowed` case;
- asks the bank again under the same key while there is no answer, for 30 minutes, and never more than 12 hours after the first call;
- finishes an ending that began, and tells the payer of a failure once;
- reads the bank's status of a payout the bank has (T-2020): first once the payout has not changed for 10 minutes, then every 10 minutes in the first hour after its payout journal and each hour after that. A final answer ends the payout as a status message would. Staff work from the case and ask for no status message for it;
- asks the bank for nothing more in that minute after three outages in a row; endings, reserves and notices that are due still go.

A payout not yet sent goes to the bank only while the checks of its request hold, read again each time (T-2026): the member, or the institution's requester, is under no account recovery hold, and an institution's requester is still its finance staff, its KYB decision opens payouts, and the payout's account is still the institution's verified payout account (T-2102). Not yet sent means the bank was never asked, even when the payout journal is posted. While one does not hold nothing is sent. The payout ends by its usual clocks (the approval's expiry; 24 hours for one with nothing set aside, approved or not), and goes once the check holds again. One already sent is followed as above, except that an institution's payout with no bank reference recorded is asked for only while its account is still the institution's verified payout account. One the bank was already asked for is otherwise held (`account_changed`).

With `payouts.nium` off, the sweep sends no payout that was not sent before: it waits, one past its cooling-off with its money set aside, and the member can still cancel that one. It goes when the flag is on again. The flag does not hold back a payout that was sent (it is asked for again, recorded or held), a reserve that is due, an ending that began, an approval that ran out, a read of its status, or a notice.

A `payout_outcome_unknown` case names its reason:

| Reason | What it means | Who acts |
|---|---|---|
| `no_answer` | the bank gave no answer for 30 minutes after the first call | ops asks the bank, as below |
| `refused_later` | the bank refused the payee on a later call; an earlier one may have been taken | ops asks the bank, as below |
| `other_provider` | the payout was asked of a provider that is no longer the bound one. A case with a `reference` is one that provider has, and it is not read until that provider is bound again | without a `reference`, ops asks the provider the case names, as below; with one, the engineer has that provider bound again or finance has its answer in writing, and the case stays open |
| `too_old_to_ask` | the first call is more than 12 hours old with no answer recorded, so it is not repeated | ops asks the bank, as below |
| `not_final` | the bank has the payout and it is not final 5 days after its payout journal | ops asks the bank for the status by the `reference`; when it is final there, the next read records it |
| `unknown_reference` | the bank does not know the `reference`, 24 hours after the payout journal | finance and the engineer compare the reference, the payout's key and the amount with the bank; nothing is sent or returned by hand. "No such payout" does not allow `not_paid` (see "The hand-made end") |
| `answer_differs` | the bank answered about another payout id, amount or currency, or its answer differs from a hand-made end | the same as `unknown_reference`; for a hand-made end, see "The hand-made end" |
| `account_changed` | an institution's payout with its payout journal posted and no bank reference, whose account is no longer the institution's verified payout account, a newer record still awaiting approval included: it is not asked for again, verifying an account again does not release it, and the bank may already have been asked | ops asks the bank, as below. The money stays set aside until the bank's answer is recorded |
| `not_allowed` | the payout was not sent: the check named in `check` (`recovery_hold`, `not_finance_staff`, `kyb_closed` or `account_changed`) does not hold, or no requester is recorded (`no_requester`), 24 hours or more after its money was set aside; it has its own case | finance: the member cancels theirs while it still cools off, or a finance member of the institution rejects one that still waits for its second approver. Otherwise, for a check named in `check`, it goes when the check holds again (a recovery hold ends by itself). For `account_changed` and `no_requester`, see below |
| `account_closed` | a payout that would end unpaid (failed or cancelled) after the member's account closed: nothing is credited back to the closed account, the payout stays open and held, the member gets no notice and it has its own case | finance and the engineer, as below |
| `stopped` | the payout still fails with an error 24 hours after its last step, or after its cooling-off or approval; it has its own case, next to one for another reason | the engineer, with the transfer's id and the error code in the case |

For `stopped`, the sweep keeps trying and the payout goes on by itself once the error is gone. Steps 4, 5 and 7 apply to it as well.
For `not_allowed`, look at the payout first. Once it reads settled or has a bank reference it has since gone to the bank, and the steps below apply. Until then, ask the bank by the payout's key only if its payout journal is posted; steps 3 and 6 apply only if it has it. Nothing else ends it: an institution's approved payout, or a member's that the member does not cancel, keeps its money set aside until the check holds.
- `account_changed`: a payout account MUST NOT be recorded or approved again merely to release a payout; it is recorded and approved only as the institution's own account on its bank's ownership letter. A finance member of the institution rejects a payout that still waits for its second approver. For an approved one, escalate to the engineer on call and finance with the transfer's id, keep the money set aside and keep the case open.
- `no_requester`: no check can hold again, and the payout does not go. Escalate to the engineer on call and finance with the transfer's id, keep the money set aside and keep the case open.

For `account_closed`, nothing is credited, posted or edited by hand. Escalate to the engineer on call and finance with the transfer's id and, where the bank was asked, its answer, and keep the case open. The sweep does not take the payout up again. A payout the bank has is still read, and if the bank reports it paid it reads settled; resolve the case then. When finance has the bank's answer that it paid, the hand-made end below ends it as `paid`; `not_paid` is refused for a closed account.

For every other reason the payout may be at the bank: the member's money MUST stay reserved until the bank's answer is recorded (T-1907), by the bank's status or by the hand-made end below.
1. Open the case and note the transfer id, amount, provider and the payout's key (the transfer's Idempotency-Key). Set the case to being worked.
2. Ask the bank named by the case whether it has a payout under that key (or under the case's `reference`, when it has one), and its status. Keep the answer with the case.
3. If the bank has it and the case has no `reference`, ask it to send the status message again. A final status is applied to the payout, or opens a `payout_webhook_unmatched` case to compare with the bank.
4. Never send the payout again by hand or under a new key, never post a journal for it, and never edit `ops.*` or `ledger.*` rows.
5. Tell a member who asks that the payout is being checked and the money is set aside. Do not promise a refund or a date.
6. If the payout does not read settled or failed within 2 business days, or the bank says it has no such payout, escalate to finance and the engineering lead with the bank's answer. Keep the case open. "No such payout", "pending" or no answer does not allow `not_paid` (see "The hand-made end").
7. Resolve the case only once the payout reads settled, failed or cancelled. Resolving moves no money, and a resolved case is not opened again for the same payout.

### The hand-made end
When the bank's status cannot end a held payout and finance has the bank's answer in writing, two finance members end it (T-2163, T-2164). It works whatever `payouts.nium` says. Each call of the three `POST`s needs a staff step-up and an Idempotency-Key.
1. `GET /admin/payouts/held` (admin, finance, ops) lists the held payouts, oldest first, with the key to ask the bank by, the bank's reference when one is recorded, the status and the open proposal.
2. One finance member proposes: `POST /admin/payouts/{id}/end-proposals` with `paid`, the bank's reference and the day, or `not_paid`. It moves nothing. Finance may propose `not_paid` only when the bank states in writing that it has not paid and will not pay this payout, naming its key or reference and its amount. "No such payout", "pending" or no answer is not enough: the money stays set aside and the case stays open.
3. A different finance member checks the status, the bank reference and the bank's answer, then approves (`.../end-proposals/approve`) or rejects with a reason (`.../end-proposals/reject`), naming the `proposalId`.
4. `paid` approved: the payout settles over its payout journal. `not_paid` approved: the money goes back to the account it came from, the payout reads failed and a member who paid is told once. Both resolve the payout's cases.

A later answer of the bank posts nothing. One that agrees with the hand-made end changes nothing. One that differs opens a `payout_outcome_unknown` case again (reason `answer_differs`) with the hand-made end and the bank's answer: escalate to finance and the engineer, who compare it with the bank, and keep the case open. Nothing is sent, returned or posted by hand.

## Member message
"Card top-ups are delayed. Your money is safe." · Channel: banner (and push to members with a transfer in flight)

## Verify it is over
- Port error rate under 1% for 30 minutes; the contract suite green on the next run.
- Reconciliation at zero breaks for the provider's next statement.
- No transfer older than one hour left in `submitted` for that port.
