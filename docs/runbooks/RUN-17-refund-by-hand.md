# RUN-17 Closure refund paid by hand
Owner: finance lead, with the support lead · Severity: SEV3; SEV2 when a member may have been paid twice or not at all · Last tested: never
Alert: none pages it. It starts with an ops case `closure_refund_by_hand` (severity high), in the admin console at `/ops?kind=closure_refund_by_hand`.
Related: REQ-WAL-005, REQ-ADM-005, T-2132, T-2133, T-2134, T-2135; flags `wallet.enabled`, `phase1.accountErasure`; port `FundingPort`; RUN-03

## What this is
- A member asked to close their account, and the funding provider cannot make one of the refunds. Its amount is set aside, the member cannot spend it, and the account stays open until the refund has ended. Zuz does not send this refund to the provider again.
- There is one case and one refund for each load, so one member can have several. Each has its own payment and its own proposal.
- Finance pays at the bank. The console only records what happened, and it takes two finance members: one proposes, another approves or rejects. No account number goes into a case, a note, a chat, an e-mail or a ticket.

## First five minutes
1. Open `/ops?kind=closure_refund_by_hand`, open the case, "Assign to me", then "Open the refund" (`/closure-refunds/{refund id}`).
2. Read the state ("Waits to be paid by hand"), the amount set aside in the member's purse and the amount to pay to the member's bank. The two can be in different currencies: what is paid is the amount "To pay to the member's bank".
3. Pay nothing yet. If the page shows a proposal, a payment may have been made already: go to step 5. Look at the bank's list of payments for the refund id too.

## Resolution path

### 1. Check at the funding provider (always, before any payment by hand)
- In the funding provider's console, find the member's payment for this load (the page gives the load id, the amount and the day) and read every refund of it. Zuz sends a closure refund under the key `closure:{member id}:{load id}`, with `:2`, `:3` and so on for a later try.
- Pay by hand only when the provider shows no refund of it, or shows it failed. If it shows a refund that is pending or completed, or you cannot read it, do not pay: Zuz goes on reading it there, and books it if the provider completes it.
- Read the case too. `providerHasRefund` on it means the provider has a refund under this key: read its state there before anything else.
- The console asks the provider again when a proposal is made and when it is approved, and refuses with "may still pay it" while the refund is one Zuz knows and the provider has not failed it. That does not replace this check, which comes before the money leaves the bank.

### 2. Find the member's own account, through support
- Support reaches the member in a conversation the member started from the signed-in app, or in a call arranged in it. Never act on an e-mail alone.
- Support tells the member what will happen (see "Member message").
- The member reads the account details to the finance member who pays, on that call, and they are typed into the bank's payment screen only. They are not written into the case, a note, a chat, an e-mail or a ticket.
- The account is in the member's own name. If it is not, stop and agree the next step with the finance lead.

### 3. Pay at the bank
- Pay exactly the amount "To pay to the member's bank", in its currency, once.
- Put the refund id in the payment's description, so that anyone can find the payment on the bank's list.
- Note the bank's payment reference and the day.

### 4. Propose
- On the refund page, "Paid at the bank": the bank's payment reference and the day paid, then "Propose paid" and confirm with your passkey. A reference that reads as an IBAN or a card number is refused. The day is from the day of the refund to today, read in Asia/Jerusalem for an IL refund and America/New_York for a US one.
- "Propose not paid" is for a refund that was not paid by hand and will not be: no payment may be on the bank's list.
- Nothing moves with a proposal. It waits 7 days for the second finance member.

### 5. A second finance member approves or rejects
- Open the same refund. Check the payment on the bank's own list (amount, currency, day, reference, refund id), and the refund at the provider again (step 1).
- Before approving a paid proposal, make sure support has told the member the payment was sent: the approval can close the account, and with `phase1.accountErasure` on, their contact details are then erased.
- "Approve", or "Reject" with a reason that quotes no account or card number. Both ask for your passkey.
- Approving "paid": the refund reads paid, the case is resolved, and the account closes if nothing else holds it open.
- Approving "not paid": the amount returns to the member's Zuz wallet, the refund ends, and the case is resolved. The account stays open, and the member's next Close refunds that load again, which can open a new case.
- A rejected or expired proposal changes nothing. Do not pay again: check the bank's list and propose again with what it shows.

### If the page says the outcome is not known
- Use "Reload this refund". A recorded proposal shows on the page. If none does, send the form again: it carries the same key.
- After an approval with no answer, a refund that reads paid offers "Send the approval again", which records nothing twice and finishes closing the account.
- Pay nothing again in any of these cases.

### If the provider has the refund after all
- The page refuses with "may still pay it" after you have paid: the member may be paid twice. Tell the finance lead, and agree with the provider that its refund is stopped or that it completes. Propose nothing that says the bank payment was not made.
- A reconciliation break in Compliance queues (`/compliance`) with reason `refund_ended_by_hand` means the provider has a refund of one that finance already ended. Check the refund at the provider and the payment at the bank, and work it as RUN-03. Money corrections are reversing journals with two-person approval. Never edit ledger rows.

## Member message
- Before the payment: "We cannot send this refund back the way you paid, so we will pay {amount} to a bank account in your name. Please do not send account details by chat or e-mail; we will take them on a call."
- After the payment, before the approval: "We sent {amount} to your bank account on {day}. Your bank may take a few days to show it. Your Zuz account closes once we have recorded the payment."
- Not paid: "Your refund was not paid. The amount is back in your Zuz wallet and your account is still open. Close your account again, or write to us."
Channel: the support conversation or call; no automatic message. Until the refund has ended, the app shows the closure as refunding, with the refund on its way.

## Verify it is over
- The refund page reads "Paid" or "Not paid: ended", and shows no proposal.
- The case reads "Resolved".
- For a paid refund, the bank's list shows exactly one payment with that refund id.
- The audit rows `closure_refund.propose` and `closure_refund.approve` are written under the refund's transfer.
- A paid refund whose account is still open: something else holds it open. When that is gone, the member's next Close closes it.
- Post-incident note within 2 business days when a member was paid twice or a wrong amount.
