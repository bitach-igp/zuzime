# ADR-018 structure review: the bank-holds-money model

Written 2026-12-02 on `origin/main` at 58b4efc. This is a review, not a decision: it does not edit ADR-018, any card or any
code. Sources were read from the repository. The published Crowded docs were re-fetched (documentation only, see section 4).
No Crowded API, sandbox, MCP tool or other vendor was called. **CONFIRMED** means a Crowded document, our own sandbox probe
recorded in the repository, or the code says it. **UNCONFIRMED** means it rests on a call paraphrase, the owner's report or
inference. **OWNER-REPORTED** means the owner said it and the repository has no record of it.

## Executive summary

The owner's model: **Zuz <-> Crowded <-> Bank.** The bank (through Crowded) holds the accounts and the real money for
everyone. Every nonprofit and every member has its own bank account, with members as sub-accounts under a nonprofit
(option 2). Zuz holds no customer money. Zuz is a platform: it onboards people, gives instructions, shows the result and
takes its fees.

ADR-018 from 2026-11-11 onwards was built for the opposite model. Under it, Zuz's ledger was the real-time record of member
money and the bank followed it: "ledger first, mirror after" (Design B), backed by float in a platform checking account.
That design gives a member money the bank does not hold yet, and it puts Zuz's float and revenue in the same account as
customer money. Both conflict with "Zuz holds none". Most of the M-series and the mirror cards should therefore be retired,
not re-scoped. What remains is smaller: onboarding, hosted payments, instructions to Crowded, and reading Crowded's events
into a view.

**Recommendations**
1. **Write ADR-019, "The bank holds the money".** It supersedes ADR-018's 2026-11-11 mirror decision (M1 to M10 and D1, D2,
   D4, D5) and restores ADR-014 decision 4 (bank first, journal after; `docs/adr/ADR-014.md:31-36`). Under ADR-019, Zuz's
   ledger has two parts: (a) Zuz's own books, for real money in Zuz's own account, and (b) a read-only **projection** of
   each customer's bank balance, built only from what Crowded reports. Nothing Zuz posts gives a member money the bank has
   not booked.
2. **Sub-account quota and nesting (section 1).** The quota was never "one". The sandbox allowed two, then Crowded raised
   it, and a third create succeeded (README:205). The production number is UNCONFIRMED. On nesting, the evidence points
   both ways: the 2026-11-16 call paraphrase says "one level only", the docs say a sub-account id works as `chapterId` in
   "most other endpoints", and the owner recalls Daniel saying it works. Nesting is UNCONFIRMED. Design so it is not
   needed: each institution is its own nonprofit or sub-entity, with members one level below it. Ask Crowded the single
   question in section 1.6.
3. **Cards (D3, section 2).** Crowded issues the cards natively. Digital cards come first and are the default for Israeli
   members; physical cards go to US addresses only. Retire the external JIT issuer and the card mirror for this rail.
   Re-write REQ-CRD-003, -005 and -008, because Crowded approves against the bank balance and has no spend-control API.
4. **D5 (section 3) is obsolete.** There is no shared platform checking account. Zuz keeps one **operating account of its
   own**, which holds only Zuz's revenue (platform charges, any FX markup, Crowded's revenue share) and pays Zuz's own
   bills.
5. **Fees (section 4).** The "fees via API" answer matches a documented endpoint that nobody had linked to T-0749:
   `POST /chapters/{chapterId}/payments/platform-charges` (CONFIRMED in the docs). Rebuild T-0737 on it. The customer's
   authorization is a contractual record that Zuz must capture and keep; the API has no mandate object.
6. **AWS-first (section 6).** Make AWS the default where AWS has a real equivalent: SES for email, AWS End User Messaging
   for SMS and WhatsApp, and SNS (or End User Messaging push) for push. Keep the vendor adapters as options. WorkOS stays
   the default for organization SSO, because Cognito has no customer-facing SCIM. Domain partners (Crowded, Airalo, Cover
   Genius, Nium) have no AWS equivalent. KYC has no real AWS equivalent either: Textract and Rekognition are building
   blocks, not a KYC service.

**Card verdicts at a glance** (detail in section 5.4; proposed new cards are named P1 to P12 and NOT added to the index)

| Verdict | Cards |
|---|---|
| Keep | T-0695, T-0696, T-0697, T-0700, T-0703, T-0734, T-0735, T-0736, T-0738, T-0740 (as re-scoped 2026-11-18), T-0747, T-0748, T-0750 to T-0755, T-0757, T-0758, T-0759 (extend), T-0761 to T-0769 (merged; partly dormant), T-1101 to T-1105, T-1109 to T-1111, T-1113, T-1116 to T-1142 |
| Re-scope | T-0041, T-0704, T-0705, T-0706, T-0707, T-0708, T-0709, T-0714, T-0715, T-0723, T-0726, T-0737, T-0739, T-0742, T-0743, T-0746, T-0749, T-0760, T-1106, T-1107, T-1108, T-1112, T-1114, T-1115 |
| Retire | T-0698, T-0699 (as design paths), T-0716, T-0717, T-0718, T-0719, T-0721, T-0722, T-0724, T-0725, T-0727, T-0728, T-0729, T-0732, T-0733; T-0741, T-0745, T-0756 unless Crowded requires fund holding |
| Add (proposed) | P1 ADR-019; P2 transaction ingest and balance projection; P3 projection reconciliation; P4 platform-charge fee port and authorization record; P5 Zuz's own books; P6 Crowded card lifecycle and ingest; P7 transfer instructions, bank first; P8 retire the dormant wallet-in-our-chapter and mirror paths; P9 nesting probe (run by a person); P10 AWS notify adapters; P11 AWS OTP adapter; P12 REQ rows |

---

## 1. Sub-account quota and nesting

### 1.1 What the API docs say (CONFIRMED, docs)
- A sub-account is a chapter that shares the parent's EIN and has its own deposit account and a treasurer (owner):
  `postman-2sBXwnuYMb.md:2729-2750`; inventory `api-inventory.md:17`, `:142`.
- **Using the id:** "Once created, subaccounts function almost identically to regular chapters. The subaccount's id can be
  used as the chapterId parameter in most other endpoints" (`postman-2sBXwnuYMb.md:2754`). The table that follows lists
  only Accounts, Contacts and Collections (supported) and Applications (not supported: "Subaccounts inherit the parent's
  bank setup"). **Sub-accounts are not listed either way.** The create endpoint repeats it: "The returned id can be used
  as chapterId in other endpoints (accounts, contacts, collections, etc.)" (`:3190`).
- **Quota:** "Subaccount creation is subject to subscription tier limits. When the limit is reached, the API returns 429"
  (`:2793-2795`); "Subject to SubAccountsCreate claim limit from subscription tier" (`:3164`); 429 "Subscription quota
  exceeded (tier limit reached)" (`:3155`). No number is published.
- **`filter[isMasterSubAccount]` and `isMasterSubEntity`** (`:1186-1194`, fields `:1263-1277`; inventory `:120`):
  `isMasterSubAccount` is "true when this chapter is a master chapter that manages same-EIN sub-accounts", and
  `isMasterSubEntity` is "true when this chapter is a master chapter that manages different-EIN sub-entities (separate
  organizations with their own EIN)". Each chapter also has one `masterChapterId`. These are per-chapter booleans and a
  single parent pointer. They say nothing about depth: a tree of any depth also fits one parent pointer per chapter.
- **Sub-entities are a second, documented hierarchy.** `POST /chapters/{chapterId}/onboarding-links` "invites someone to
  set up a new child chapter inside an existing chapter's organization ... Use this when a child chapter needs its own
  KYB, for example, it does not share the parent organization's EIN" (`:1476-1479`). This is how an institution with its
  own EIN can sit under a master chapter without being a same-EIN sub-account.

### 1.2 What the README questions say
- **Q2** (README:92): "Subscription tier limits the number of sub-accounts (Postman, 429)." This is from a 2026-11-04
  recording; the recording itself is not in the repository.
- **Q22** (README:153): "Observed 2026-11-10: our sandbox allows two sub-accounts (the third create answered 429
  `SubscriptionQuotaExceededError`, 'Limit has already been reached'); ask for the production tier's number."
- **Q53** (README:250): "sub-accounts are one level only, issued by an account holder" [00:32:55-00:34:14,
  00:38:47-00:39:45].
- **Q58** (README:255): "Open. Can the nonprofit route issue per-child sub-accounts by API? One level only
  [00:38:47-00:39:45]; counts, tier limits ...".
- **Q60** (README:257): "Zuz's nonprofit would be a full Crowded customer with its own KYB, not itself a sub-account
  (sub-accounts go one level). Can our partner token create sub-accounts under it ..., what is the production sub-account
  quota (the API answers 429; question 22), and who can raise it?"
- **Q50** (README:247): the live plan is `Custom` with "sub-accounts allowed". No number is given.

### 1.3 The 2026-11-16 call transcript
**The transcript is not in the repository.** All branches (277 remote refs) and the git history were searched; no
transcript file exists and none was ever deleted. Commit c46b7a5 ("verified call findings") changed only the ADR, the
README and cards. What the repository has is a set of **paraphrases with timestamps**, written on 2026-11-17 "checked
against the transcript". Their speaker labels are only "Crowded" and "the owner" (ADR-018:425). So no line can be quoted
verbatim here, and nothing in the repository attributes a line to Daniel. The paraphrases, as written:

- *Against nesting:* "sub-accounts go one level only, and for families only under the nonprofit for exempt purposes"
  [00:38:47-00:39:45, 00:46:00] (ADR-018:427). "Hierarchy: a customer has their own account, bank account and card, and
  can issue sub-accounts one level down only" [00:38:47-00:39:45] (README:316). "The nonprofit must be a full Crowded
  customer, not itself a sub-account. Sub-accounts go one level only" [00:38:47-00:39:45] (ADR-018:448).
- *For nesting:* nothing in the repository. The owner recalls Daniel saying that a child's id can be used as the parent to
  create a new child (OWNER-REPORTED; when he said it is not recorded). The repository places Daniel (also "Dan") on the
  2026-11-29 commercial call and in follow-ups (README:333, 335, 336). It never places him on the 2026-11-16 call.

How the two can both be true: Daniel's statement matches the documented sentence "the subaccount's id can be used as the
chapterId parameter in most other endpoints" (`:2754`). "One level" may describe the product's intended use (exempt-purpose
sub-accounts under a nonprofit) rather than an API limit. Or it may be a real limit that the generic doc sentence glosses
over. The repository cannot tell which.

### 1.4 What the sandbox showed (CONFIRMED, our probes)
- Sub-account creation was switched on for us on 2026-11-10; before that it answered `401 UnauthorizedUser`
  (README:157, 189).
- **Quota:** two sub-accounts were allowed at first. The third create answered `429 SubscriptionQuotaExceededError`.
  Crowded "set a custom amount the same evening" and a third create then answered 201 (2026-11-10, 21:23) (README:205).
  The quota is checked before the idempotency lookup (README:206).
- A sub-account read returns `masterChapterId`, `isMasterSubAccount: false` and `isMasterSubEntity: false` (README:206).
  This is expected for a fresh sub-account with no children, so it neither proves nor rules out nesting.
- **Nesting was never tried.** No probe called `POST /chapters/{subAccountId}/subaccounts`.

### 1.5 Verdict

| Claim | Status | Evidence |
|---|---|---|
| The quota is one | **WRONG** | Two in the sandbox at first, then lifted; a third succeeded (README:153, 205) |
| A tier quota exists and over it the API answers 429 | CONFIRMED | `postman-2sBXwnuYMb.md:2795, 3155, 3164`; sandbox (README:205) |
| Our production quota (number) | UNCONFIRMED | Q22, Q50, Q60; the plan says only "sub-accounts allowed" |
| Whether the quota counts per partner, per organization or per master chapter | UNCONFIRMED | Not documented; the claim name `SubAccountsCreate` suggests a per-subscription count |
| A sub-account id works as `chapterId` for accounts, contacts and collections | CONFIRMED (docs) | `:2754-2790`, `:3190` |
| A sub-account can itself be the parent of further sub-accounts | **UNCONFIRMED, conflicting** | Against: call paraphrase (README:316, ADR-018:448). For: OWNER-REPORTED Daniel statement and the generic doc sentence. Never probed |
| An institution with its own EIN can sit under a master chapter as a sub-entity | CONFIRMED (docs) | `:1476-1479` (`onboarding-links`), `isMasterSubEntity` |

**Design consequence.** Do not build anything that depends on nesting. The model "every nonprofit and its members" maps to
**institution nonprofit (a full customer, or a sub-entity with its own EIN) -> member sub-accounts, one level.** It needs
nesting only if institutions are made same-EIN sub-accounts of Zuz's nonprofit, and that would also put every member under
Zuz's nonprofit's EIN (see 5.2, "whose money").

### 1.6 The single question for Crowded
> "In production on our plan, can a sub-account created with `POST /chapters/{id}/subaccounts` itself be used as the
> `{chapterId}` of `POST /chapters/{chapterId}/subaccounts` to create sub-accounts under it, and if so to what depth, with
> the `SubAccountsCreate` quota counted per partner or per master chapter?"

A person could also settle the sandbox half of this with one call, recorded as a handoff (P9). A sandbox answer is not a
production answer; README:179 notes that the sandbox is a superset of the docs.

---

## 2. Cards (D3)

### 2.1 Evidence
- **OWNER-REPORTED (outside our system):** Ezra opened his Crowded account and received a physical card, US-only, four days
  later. Virtual cards should be available right away once the account is approved. Neither is in the repository. The
  four-day delivery is a single observation.
- **CONFIRMED (sandbox, 2026-11-11, README:275-277):** a digital Visa can be created on a member `wallet` account
  (`POST /chapters/{id}/cards`, `type: digital`). The card spends that account's balance. An authorization places a
  `hold` on the account. Crowded itself declines spend above `available` (`InsufficientFunds`). "There is no step where we
  approve it" (README:237).
- **CONFIRMED (docs):** physical cards ship to a "Delivery address (US only)" (`postman-2sBXwnuYMb.md:5249-5252`).
  "Physical card issuance must be enabled for the chapter" (`:4436`). Creating a physical card also creates a digital one
  (`:5212`). Freeze, unfreeze, close, lost, stolen and replace exist (`:5595-5935`; inventory `:172-177`). There is **no
  spend-control, MCC, limit-setting, PIN or activation endpoint**, and authorization events are notifications only
  (inventory `:409-412`). Everything is US-addressed (inventory `:406`). The custom plan allows 10 cards per account (README:247).
- **CONFIRMED (docs, re-read today):** Crowded's SDK has `<crowded-card>`, which shows card details inside Crowded's iframe
  (developer.crowdedfinance.com, Components).
- **UNCONFIRMED:** that a card can be issued on a **sub-account's** deposit account to its owner (Q61, T-0760, ADR-018
  Thursday B). `depositProduct` accepts `checking` (README:275), and a sub-account's own account looks like a checking
  account, so it is plausible but untested. Push provisioning to Apple and Google Wallet is stated only in the 2026-11-04
  recording (README:44, 118). Whether a non-US resident can hold a card is open (Q20). The digital card "right away" is
  OWNER-REPORTED.

### 2.2 Re-assessing D3
ADR-018 recommended "external JIT issuer, mirror" (ADR-018:357; M5 at :299-316). That path needs an issuer whose
settlement Zuz funds from a platform checking account, followed by a mirror leg. In other words, Zuz fronts card money,
which is exactly what the new model forbids. Under "the bank holds everyone's money" the card belongs to the bank account:
Crowded approves against the bank balance, and Zuz only reads what happened.

**Recommendation: D3 = Crowded issues, natively.** It is digital first. Physical cards go only to members with a US
mailing address. Israeli members get a digital card with Apple or Google Pay, subject to Q20 and the program's FX and
cross-border terms. The external-issuer path and its JIT code (`apps/api/src/cards/jit.ts`, `CardIssuingPort` simulator,
ADR-006) stay dormant for this rail.

### 2.3 What that means for REQ-CRD (`specs/requirements.md:34-42`)

| REQ | Under Crowded-native cards |
|---|---|
| CRD-001 virtual card within 60 s of T2 approval | Feasible if a digital card can be created when the sub-account opens (`withDigitalCard` or `POST .../cards`). Re-word the trigger to "bank account approved", not "our T2" |
| CRD-002 PAN and CVV only through the processor's PCI component | Met by `<crowded-card>` (iframe). Q69 asks whether it reveals the full PAN and CVV |
| CRD-003 JIT decision under 300 ms p99 | **Obsolete for this rail**: there is no JIT and Crowded decides. Retire, or limit it to a future external issuer |
| CRD-004 freeze applies to the next authorization and all device tokens | Partly: the freeze endpoint exists; whether it reaches wallet tokens is UNCONFIRMED |
| CRD-005 funder controls override member settings | **Cannot be enforced**: no spend-control API. Re-scope to "freeze, notify, report", or ask Crowded for controls |
| CRD-006 in-app push provisioning | UNCONFIRMED (recording only); no API seen |
| CRD-007 token lifecycle webhooks | UNCONFIRMED; only `finance.authorization.*` and `finance.transaction.*` are seen |
| CRD-008 parent setting for agent purchases | Cannot be enforced without controls; re-scope or drop |
| CRD-009 physical shipping and in-app activation | US addresses only; no activation endpoint ("replacement does not require activation", `:4499`) |

**JIT and spend-control design.** Retire the card mirror (T-0725) and the unmirrored-exposure cap on authorizations
(T-0724). The card work becomes one card (P6, which re-scopes T-0726 and T-0760). It covers issuing digital cards at
account open; freeze, unfreeze, lost and stolen through the API; ingesting `finance.authorization.*` and
`finance.transaction.created` into the projection; and showing details through `<crowded-card>`. Every limit the bank
does not enforce becomes a notification, not a block. Say so plainly in REQ-CRD-005.

**US-only shipping and Israeli members.** Do not plan on physical cards for Israel. Forwarding a US-shipped card abroad
is a compliance and fraud question for Crowded, not a workaround. Ask Q20 in writing: can digital cards be issued to
non-US residents, which ID they use, and whether wallet provisioning works for Israeli Apple and Google accounts.

---

## 3. D5, "one checking account", explained

**What it is.** In the mirror design every member had a `wallet` account inside one platform chapter, and every Crowded
book payment "must have the chapter checking account on one side" (ADR-018:252-256). That one checking account was the hub
for every leg, and it carried Zuz's float. D5 (ADR-018:359) asked whether this single checking account may also hold
platform revenue (`fee_income`), vendor payables (`addon_payable`), institution money (`institution_master`) and the FX
position, all together with the float, proved only in aggregate (M6.4). The proposed default was yes, one account.

**Does it survive the new model? No.** That account would hold Zuz's float (its own money lent into member balances),
Zuz's revenue and customers' money in transit, all in one place. That is commingling, and it is the "Zuz holds customer
money" the owner has ruled out. Under option 2 there is no platform member chapter at all. Each member's money sits in
their own sub-account. The nonprofit's own checking account holds the nonprofit's money, for example donations not yet
allocated, and that money is the nonprofit's, not Zuz's.

**What Zuz's own account holds.** One ZuZ LLC operating account, at Crowded or any bank, that is never a hop in a
customer flow:
- **In:** platform charges collected through `platform-charges` (section 4) into what the docs call the partner's
  "platform charge account" (`postman-2sBXwnuYMb.md:10482`); any FX markup Crowded remits to the platform (the mechanism
  is UNCONFIRMED, and the 1% cap reading is disputed, Q75, README:272); Crowded's revenue share on float and interchange,
  paid monthly, not nightly (README:159, 302); setup fees Zuz charges institutions.
- **Out:** Crowded's platform fee ($10,000 setup, then the monthly fee after six free months, not final until signed,
  README:333); vendors Zuz pays for what it sells itself (eSIM, insurance); payroll and costs.
- **Never:** float, member balances, institution balances, or money "on its way" between customers.

D5 is replaced by a simpler rule: **customer money never touches a Zuz account, and Zuz's books cover only Zuz's
account** (P5).

---

## 4. Fees: "Done via api, it's not a dashboard feature"

### 4.1 What was checked
- The two Postman views were re-fetched today with `node tools/crowded-docs.mjs` (documentation only). The live views
  differ from the committed snapshots **only in randomized example values** (idempotency keys and example IPs, 8 lines
  per view). So `--check` currently reports a change that is not a content change: the tool should ignore example
  bodies. Nothing new about fees.
- developer.crowdedfinance.com was fetched (curl; four pages: Introduction, Crowded Collect, Crowded Components, Crowded
  Payment Iframe). It documents the browser SDKs only and links to the same Postman view for the API. **It has no
  fee-on-transaction content.** It does add something the repository has not recorded: an **`<crowded-ach-button>`**
  component, "powered by Plaid Link: the user taps the button, connects their bank through Plaid, and the selected
  account is charged via ACH". Payment is still against a collection and intent. The repository's notes (README Q66, Q68)
  only know a `CrowdedPayACH` pop-up. It also documents `<crowded-digital-wallet-buttons>` (Apple Pay and Google Pay)
  in detail, so ADR-018 A3's "assume unavailable" is out of date.
- The WhatsApp quote of 2026-12-02 is OWNER-REPORTED. It is not in the repository.

### 4.2 The fee API (CONFIRMED, docs; never called by us)
**`POST /api/v1/chapters/{chapterId}/payments/platform-charges`**, "Collect platform charges from a chapter's account"
(`postman-2sBXwnuYMb.md:10351-10520`; `postman-2sBYArTsS6.md:12573`; inventory `api-inventory.md:232`):
- Body `data`: `sourceAccountId` (a deposit account of the chapter), `amount` (USD cents), `description`, and
  `idempotencyKey` (required).
- Response: `chapterId`, `sourceAccountId`, `amount`, `transactionId`, and `status` `Pending | Sent | Rejected`, with
  `reason` and `reasonCode` (`InsufficientFunds`, `AccountClosed`, `AccountFrozen`, `Unknown`). A rejection is HTTP 201
  with `status: Rejected`. The amount may not exceed `available`.
- Errors: 400, 403 ("Partner not authorized for this chapter"), and 404 for "Chapter, source account, or **platform charge
  account** not found". The destination is a partner-level account that Crowded configures; it is not in the request.
- Unlike `release-funds` and `move-fees`, it does **not** require fund holding (`:9760-9783` cover those two).

Related endpoints: `move-fees` (from held collection funds to a partner account, needs fund holding, `:10196`);
`userPaysFees` on a collection (the payer pays Crowded's processing fee, README:177); `applyFee` on an originated ACH
(README:187). None of these is Zuz's own fee.

This matches "done via API, not a dashboard feature". It is the most likely meaning (UNCONFIRMED until Crowded names
it). The 2026-11-16 note "fees and membership charges are configured through the API; the developer is to research the
fields" [00:45:11-00:45:40] (README:314) was never linked to this endpoint. T-0749's plan step (1) is answered by it.

### 4.3 The authorization (T-0749, T-0737; Q49, Q57)
The API has no authorization or mandate object. A platform charge is a transfer the partner token can make on its own.
The order form says the platform needs the entity's and/or individual's authorization (README:336). So the authorization
is a **contractual record that Zuz must hold**, not an API field. Proposed (P4):
- Capture the account holder's signed authorization at onboarding: who signed, for which account, the fee schedule, the
  version, the time and the IP. Store it as an append-only consent record. Refuse any charge without a live consent.
- Under option 2 the account holder of a sub-account is the **nonprofit** (same EIN). The sub-account owner is a
  treasurer. Counsel decides whose signature is needed and whether a fee may be charged on exempt-purpose money
  (T-0759 Q6).
- A per-transaction fee is a platform charge keyed from the transfer key (`{transferKey}:fee`, a UUID v4 as T-0734
  requires), made only **after** the bank confirms the transaction it prices. A membership fee is a platform charge once
  per period. A rejection (`InsufficientFunds`) is dunning, not a retry loop.

**T-0737 re-scope.** "Deducted from the member's wallet balance" becomes "a platform charge on the member's (or the
nonprofit's) account, under a recorded authorization". The ledger records Zuz's fee income when Crowded reports `Sent`;
it does not deduct a balance Zuz keeps. F6 (mirror) disappears. F1 to F5 and F7 stand, re-worded.

**Still to ask Crowded:** confirm `platform-charges` is the API Daniel's team meant; set up our platform charge account;
can a charge be made on a sub-account's account by the partner token; fees and limits on the charge itself; does it show
on the customer's statement and with what description; and who must sign the authorization.

---

## 5. The whole approach under Zuz <-> Crowded <-> Bank

### 5.1 What Zuz's ledger is
Today the ledger is the real-time book of member balances: wallet, pending, holds, P2P and FX (REQ-WAL-001, REQ-LED-*).
Under the new model the bank's books are the record. Zuz's ledger then has three roles, each insert-only as today:
1. **Zuz's own books.** These are real double-entry accounts for real money in Zuz's operating account: fee income, FX
   income, revenue share, Crowded fees, vendor payables for what Zuz itself sells. They are reconciled against Zuz's own
   bank statement (P5).
2. **The customer-balance projection.** These are memo accounts per customer bank account. They are posted **only** from
   Crowded's transactions (`finance.transaction.created`, the collect payment events, card authorizations), keyed by
   Crowded's transaction id in `ops.external_ref`. Their balance is "what the bank has told us". They are not Zuz's
   liabilities. They make the app fast and the history searchable, and they hold Zuz's own context: category, purpose,
   the Israel connection, donation chain and receipts. `available` is the bank's `available`.
3. **The instruction log** (`ops.transfer`, unchanged). Every instruction Zuz sends to Crowded (a collection, a transfer
   between sub-accounts, a platform charge, a card action) is a deterministic workflow whose id is the idempotency key, as
   AGENTS.md requires. Its outcome comes from Crowded. A journal in the projection follows the bank; it never leads it.

This is ADR-014 decision 4 again ("the ledger stays a shadow ... the funding transfer and the book transfer arrive as port
calls ..., before the journal", `docs/adr/ADR-014.md:31-36`). The constitution's insert-only rule, reversing journals and
idempotency all carry over unchanged.

### 5.2 Assumptions and decisions of ADR-018, one by one

| Item | Where | Verdict under the new model | Why |
|---|---|---|---|
| A1 member = contact + `wallet` account in the platform chapter | ADR-018:24 | **Wrong** (already not chosen 2026-11-18) | The platform chapter would hold members' money |
| A2 Crowded is the KYC authority for its accounts | :35 | **Stands, stronger** | The bank's KYC is the gate. Zuz's `KycPort` only gates app features |
| A3 a load is a collection plus an intent | :44 | **Stands**, re-targeted | The collection sits in the member's sub-account or the nonprofit's chapter. Apple Pay, Google Pay and Plaid ACH buttons now exist in the SDK |
| A4 settlement: our hold, then `release-funds`, then a book payment | :57 | **Wrong** | Fund holding lets the partner control when customer money is released. Leave it off (it is off: README:216) and let collections settle to the account. The bank's `hold` and `available` are the truth |
| A5 a return after release is a platform loss | :71 | **Re-scope** | The loss falls on the account holder at the bank. Zuz ingests the return and notifies. Who bears a negative balance is still Q34 and Q46 |
| A6 refunds | :77 | Stands for cards (30 days); closures are a bank action | |
| A7 and M6 books: per-member equality | :81, :317 | **Re-scope** | Equality now means projection equals bank, a missed-event check (P3), not proof of a mirror |
| A8 `FundingPort` hosted shape | :88 | Stands (T-0697) | |
| A9 billing out of scope | :91 | Replaced by platform charges (section 4) | |
| **Decision 2026-11-11: mirror every wallet movement** | :206-212 | **Retire** | It assumed Zuz's ledger leads and the bank follows |
| M1 ledger first, Design B (and Design A as the alternative) | :220-250 | **Retire both as mirror designs.** Keep the A shape as "instruction, then projection" | B gives money the bank does not hold. A as a mirror still assumes Zuz moves a pool |
| M2 wallet-to-wallet as two legs through checking | :251 | **Retire** | There is no shared checking. Between sub-accounts, use an internal ACH counterparty (instant and free, "may", Q45) or `subaccounts/fund` (parent to child) |
| M3 and D2 instant ACH access | :271-284, :356 | **Moot** | Access is the bank's `available`. Instant access would be Zuz's credit |
| M4 and D4 USD only; ILS purse ledger-only | :285-298, :358 | **Re-scope: the ILS purse cannot be ledger-only** | A ledger-only shekel balance backed by Zuz's `fx_position` is Zuz holding customer money. ILS waits for Crowded's ILS wallets (Q44, Q55, Q59) |
| M5 and D3 cards | :299-316, :357 | **D3 = Crowded issues** (section 2) | |
| M7 outage cap | :332 | **Retire** | No unmirrored exposure exists. During an outage, instructions wait and the app shows "pending at bank" |
| M8 institution money location | :339 | **Re-scope** | An institution's money is in its own account. A fee or allowance is a transfer between two bank accounts |
| M9 cut-over at zero | :344 | **Retire** | |
| M10 a Crowded account for every mirrored member | :347 | **Re-scope** | It becomes "a sub-account for every member who banks" (T-0750 to T-0754) |
| D1 Design B or A | :355 | **Retire** | |
| D5 one checking | :359 | **Retire** (section 3) | |
| Design 2026-11-12: self top-ups first | :414-422 | Stands in spirit; the credit step goes | |
| Option (ii), 2026-11-18 | :443-451 | **Stands.** Add: a same-EIN sub-account is legally the nonprofit's account. Counsel must say whose money it is, and whether Zuz controlling "Zuz's nonprofit" is holding customer money by another route | See 5.5 |
| Hosted load flow (T-0697, T-0700, T-0714, T-0715, T-0755) | | **Keep** | It is the bank's collection page; Zuz only starts it and reads the result |
| Release-funds credit (T-0704, T-0741, T-0745, T-0756) | | **Retire** unless Crowded requires fund holding for sub-accounts | |
| Outbox and mirror queue (T-0716, T-0717, T-0722, T-0728) | | **Retire** | Ingest is through the existing `/webhooks/crowded` receiver plus a periodic listing backfill |
| Planner (T-0721) | | **Retire** | No legs to plan |
| Reconciliation (T-0707, T-0708, T-0732) | | **Re-scope** into P3 (projection vs bank) and P5 (Zuz's own account) | |
| Wallet-in-our-chapter adapters (T-0698, T-0699, T-0740 pre-2026-11-18) | | **Retire as design paths**; guard the code (P8) | The ADR's "keep for reversal" keeps a path the owner has ruled out |
| Membership fee from the wallet (T-0737) | | **Re-scope** to platform charges (P4) | |
| P2P send (T-0505 path, T-0723) | | **Re-scope** to P7, bank first, then the projection; counsel on member-to-member inside a nonprofit | |
| FX and the club rate (REQ-WAL-006, `fx_position`) | | **Blocked** until Crowded FX and ILS; the markup is income only when Crowded remits it (Q75) | |
| Payouts (Masav and Nium through Zuz's pool) | | **Re-scope**: a payout leaves the member's bank account, never Zuz's pool. ILS waits for Crowded | |
| Add-ons (eSIM and insurance paid from the wallet, `addon_payable`) | | **Re-scope** | Zuz sells as a merchant. The member pays by Crowded card, or by a collection into **Zuz's** account. Counsel: may exempt-purpose money buy them? |
| Allowances and institution fees (`institution_master`) | | **Re-scope** | Transfers between the institution's account and the member's sub-account, as instructions |

### 5.3 What is still needed
Onboarding (T-0738, T-0750 to T-0754, the white-label KYC/KYB pass-through); the hosted collection (T-0697, T-0700,
T-0714, T-0715, T-0755); event ingest (T-0703, T-0757, P2); transfer instructions (P7: nonprofit to member, institution to
member, member to member if counsel allows, payout to an external account); platform charges and authorization (P4);
Crowded-native cards (P6); the projection and its reconciliation (P2, P3); Zuz's own books (P5); receipts by the
nonprofit (T-1108 re-scoped); the counsel brief (T-0759, extended).

### 5.4 Card plan (T-0695 to T-0769 and T-1101 to T-1142)

| Card | Verdict | Note |
|---|---|---|
| T-0041 | Re-scope | The Stripe choice stays dormant (out per ADR-018). Add AWS choices for notify (P10) |
| T-0695, T-0696, T-0734, T-0735 | Keep | Adapter hygiene; the lookup-by-name pattern for sub-accounts |
| T-0697, T-0700 | Keep | Hosted load |
| T-0698, T-0699 | Retire (design path) | Code dormant; P8 guards or removes it |
| T-0703 | Keep | Events become projection input |
| T-0704 | Re-scope | Becomes the allocation instruction (nonprofit to sub-account) if donations land at the nonprofit, else retire |
| T-0705 | Re-scope | The journal follows the bank. No ACH hold journal |
| T-0706 | Re-scope | Closure is a bank action; card refund within 30 days stays; counsel |
| T-0707, T-0708 | Re-scope | Into P3 |
| T-0709 | Re-scope | Composite binding without `memberChapterId`, checking or mirror keys; nonprofit chapter ids |
| T-0714, T-0715 | Re-scope | Pay into the sub-account; the app shows the bank's status |
| T-0716, T-0717, T-0718, T-0719, T-0721, T-0722, T-0724, T-0728, T-0732 | Retire | Mirror chain |
| T-0723 | Re-scope | Into P7 |
| T-0725 | Retire | Card mirror |
| T-0726, T-0760 | Re-scope | Into P6. D3 answered: Crowded issues |
| T-0727, T-0729, T-0733 | Retire | Shared checking, float, instant ACH |
| T-0736 | Keep | Billing flags off |
| T-0737 | Re-scope | Platform charges (P4) |
| T-0738 | Keep | Owner contact |
| T-0739 | Re-scope | Terraform: nonprofit chapter values only |
| T-0740 | Keep (as re-scoped) | Sub-account gate |
| T-0741, T-0745, T-0756 | Retire unless fund holding is required | |
| T-0742 | Re-scope | A return updates the projection and notifies; not a platform-loss case |
| T-0743, T-0746 | Re-scope | End to end and runbook for the surviving path |
| T-0747, T-0748 | Keep | |
| T-0749 | Re-scope (answer) | The field is `platform-charges`; what remains is the authorization record (P4) |
| T-0750 to T-0755, T-0757 | Keep | |
| T-0758 | Keep | The donation flow is the core phase 1 path |
| T-0759 | Keep, extend | Add: whose money is a same-EIN sub-account; Zuz's control of its nonprofit; fees on exempt money |
| T-0761 to T-0769 | Keep (merged) | The credit markers go dormant if T-0741 is retired |
| T-1101 to T-1105, T-1109, T-1110, T-1113, T-1135 to T-1139 | Keep | No money moves |
| T-1106 | Keep | Frame it as "the nonprofit is the account holder" |
| T-1107 | Re-scope | The chain is real bank movements (collection to nonprofit, then allocation to sub-account); the ledger records the projection and context |
| T-1108 | Re-scope | The nonprofit issues receipts. Lead, UNCONFIRMED: the Crowded MCP server visible in this session lists tools named `issue_tax_receipt`, `file_990n` and `tag_transactions`. Never called. Ask Crowded whether the partner API has them (N1, N11) |
| T-1111 | Keep | |
| T-1112 | Re-scope | The bank's owner KYC is authoritative; Zuz adds category evidence |
| T-1114 | Re-scope | The launch checklist loses "bank approval for book transfers and wallet" and gains Crowded production readiness, counsel and the authorization record |
| T-1115 | Re-scope (extend) | Add the nesting question (1.6), platform charges, international digital cards |
| T-1116 to T-1134, T-1140 to T-1142 | Keep | Staff SSO (WorkOS stays) |
| P1 | Add | ADR-019 "The bank holds the money" (supersedes the 2026-11-11 mirror decision and M1 to M10) |
| P2 | Add | Crowded transaction ingest into the per-account projection, with backfill by listing |
| P3 | Add | Nightly projection reconciliation per account (a missed event is a break) |
| P4 | Add | `PlatformChargePort` plus the authorization consent record; replaces the T-0737 shape |
| P5 | Add | Zuz's own books and the reconciliation of Zuz's operating account |
| P6 | Add | Crowded card lifecycle and ingest (digital at open, freeze, lost and stolen, `<crowded-card>`) |
| P7 | Add | Transfer instructions, bank first (internal ACH counterparty or `subaccounts/fund`), journal after |
| P8 | Add | Make `wallet.mirror` and the wallet-in-our-chapter adapters unbindable in production, then remove them |
| P9 | Add | Person-run sandbox probe of nesting (handoff), one call |
| P10 | Add | AWS notify adapters (SES, End User Messaging SMS and Social, SNS push), one card each |
| P11 | Add | AWS OTP adapter for `AuthPort` (or keep Twilio Verify) |
| P12 | Add | REQ rows: "a customer balance shown equals the bank's", rewritten REQ-CRD and REQ-WAL-003 to -006 |

### 5.5 Open questions
**For counsel** (extend T-0759):
1. In a same-EIN sub-account, whose money is it, the nonprofit's or the member's? Can a member be told "your bank account"?
2. If Zuz (or its founders) controls "Zuz's nonprofit", is Zuz holding customer money indirectly? Is an institution's
   own nonprofit cleaner?
3. May Zuz charge platform fees on exempt-purpose money, and who must sign the authorization?
4. Member-to-member transfers between sub-accounts of one nonprofit, and add-on purchases from them: private benefit?
5. A parent's donation earmarked for a named child: deductibility, control language, receipts (N1 and N2).
6. Closure: what happens to a sub-account balance when a member leaves?

**For Crowded** (extend T-1115, in writing):
1. The nesting question (1.6), and the production `SubAccountsCreate` quota.
2. Is `platform-charges` the fee API you meant; configure our platform charge account; can it charge a sub-account's
   account; fees and limits on it; statement text; the authorization you require.
3. Can a digital card be issued on a sub-account's account to its owner at approval, can non-US residents hold one,
   does wallet provisioning work in Israel, and is international physical shipping planned?
4. A negative balance after an ACH return in a sub-account: who bears it (Q34, Q46)?
5. The best way to move money between sub-accounts of different nonprofits: is the internal ACH instant conversion
   guaranteed in production (Q45, Q64)?
6. ILS wallets and payouts for sub-accounts: partner, date, sandbox (Q44, Q55, Q59).

### 5.6 Phase 1 impacts (`docs/ops/phase-1-gap-analysis.md`)
- **Gap 4a** ("send to a person in Israel ... USD to ILS at the club rate", :18) is **not** "built (sim)" under the new
  model. The ledger-side P2P and FX it relies on hold customer value at Zuz. A send becomes a bank transfer between
  accounts (P7). ILS waits for Crowded.
- **Gap 6** (the organization in the middle, :22) fits naturally. The nonprofit's chapter is the middle, and the chain is
  real bank movement. T-1107 records it rather than inventing it.
- **T-1104** (invite, no money until joined) is still right. Under the new model a gift for someone not yet onboarded can
  only sit at the nonprofit as the nonprofit's money (N6, counsel).
- **Launch checklist** (:61): replace "bank approval for book transfers and wallet (`p2p.enabled`, `wallet.enabled`)" with
  Crowded production readiness for sub-accounts, platform charges and cards; add the authorization record and counsel's
  answers.
- **Conflict 3** (:84), "fees by direct-debit authorization versus no authorization object", is resolved by section 4: the
  charge is `platform-charges` and the authorization is our own record.

---

## 6. AWS-first services

### 6.1 Inventory of ports and adapters
Ports are in `packages/ports/src/catalogue.ts:16-38`; adapters are in `packages/adapters/src/*`; choices are
`PROVIDER_*` in `apps/api/src/config.ts`. The infrastructure is already AWS: ECS, RDS, KMS, Secrets Manager, CloudFront
and WAF, Route 53 and SNS alarm topics (`infra/terraform/modules/*`).

| Port (capability) | Adapter today | AWS equivalent | Drop-in behind the port? | Recommended default |
|---|---|---|---|---|
| `NotifyPort`, email | Postmark (`postmark/`) | **Amazon SES** (v2 API) | **Nearly.** `send` maps directly; `getDelivery` needs a delivery-status store fed by SES event destinations, because SES has no message GET; idempotency stays in our adapter, as the Twilio adapter does today | **SES**; Postmark optional |
| `NotifyPort`, SMS | Twilio (`twilio/`) | **AWS End User Messaging SMS** (`pinpoint-sms-voice-v2`, `SendTextMessage`) or SNS SMS | Nearly. Delivery status comes through event destinations, as with SES | **End User Messaging SMS**; Twilio optional |
| `NotifyPort`, push | Expo (`expo-push/`) | **Amazon SNS mobile push** (APNs and FCM platform applications) or End User Messaging push | **No.** The app registers **Expo** push tokens. SNS needs native APNs and FCM tokens (`getDevicePushTokenAsync`), so it needs a mobile change, plus APNs and FCM credentials in AWS | Keep Expo until a mobile card; then SNS |
| `NotifyPort`, WhatsApp (`notify.whatsapp`, no adapter) | none | **AWS End User Messaging Social** (WhatsApp Business) | New adapter; Meta templates are approved per language | **End User Messaging Social** |
| `AuthPort`, OTP (vendor `twilio-verify`, no adapter bound) | none | No managed OTP service outside Cognito. Self-managed: generate the code, store a hash, send by End User Messaging SMS | Yes behind `startOtp`/`verifyOtp`, but the adapter then owns code generation, attempts and expiry (today that is "only inside the provider", `apps/api/src/auth/otp.ts:1-3`) | **AWS self-managed OTP** (P11), or Twilio Verify if fraud tooling is wanted |
| `AuthPort`, passkeys | in-house (simplewebauthn) | Cognito supports passkeys | Not needed | Keep in-house |
| `FederatedIdPPort` | Apple, Google (in-house JWKS verification) | Cognito social IdPs | Not needed: no vendor cost and no secret beyond Apple's key | Keep in-house |
| `OrgIdPPort` | WorkOS (`workos/`) | Cognito user pools (SAML or OIDC per IdP); IAM Identity Center | **No.** Cognito has no customer-facing SCIM directory sync, which the deprovisioning path relies on (T-1116 to T-1134). IAM Identity Center is for workforce access to AWS and its own apps, not institutions' staff in our product | **Keep WorkOS** |
| `KycPort` | none bound | Rekognition Face Liveness and CompareFaces; Textract `AnalyzeID` | **No.** These are building blocks: no sanctions or PEP screening, no document-authenticity checks. `AnalyzeID` reads US licences and passports, not a Teudat Zehut (to my knowledge; verify). AGENTS.md also forbids storing KYC images | **No AWS default.** The bank's KYC is authoritative (5.2, A2); a KYC vendor is optional for app tiers |
| `KybPort` | none | none | none | Vendor (Middesk, Persona and others) or the bank's KYB |
| `BillingPort`, `FundingPort` | Stripe, Crowded | none | none | Stripe out (ADR-018); Crowded and P4 |
| `InstitutionBankingPort`, `MemberSubAccountPort` | Crowded | none | none | Crowded |
| `CardIssuingPort`, `WalletProvisioningPort` | simulator | none | none | Crowded-native (section 2) |
| `FxPort`, `PayoutPort`, `IlPayInitPort`, `BankPort` | simulator | none | none | Crowded when ILS is live; licensed partners |
| `EsimPort` | Airalo | none | none | Airalo |
| `InsurancePort` | Cover Genius | none | none | Cover Genius |
| `ConciergePort` | partner API and email bridge (`concierge/`) | The email bridge can run on **SES** (sending, plus SES inbound receiving for replies) | Through `NotifyPort` already | SES under the bridge |
| `PassPort` | none | none | none | Apple PassKit and Google Wallet |
| `EventsPort` (outbound webhooks) | in-house (Svix listed) | EventBridge API destinations | Not a good fit: no Standard Webhooks signing, retries capped at 24 hours | Keep in-house |
| Storage (no port) | S3 for logs (`modules/log-bucket`) | **S3** with KMS for exports and receipts PDFs; never KYC images | n/a | S3 |
| Secrets | Secrets Manager (`modules/secrets`) | (already AWS) | n/a | AWS adapters use the ECS task **IAM role**, so the Twilio, Postmark and Expo secret containers go away |

### 6.2 Real caveats
- **Pinpoint retirement.** To my knowledge (training data to June 2026), AWS announced end of support for Amazon Pinpoint's
  engagement features (segments, campaigns, journeys, analytics) on **30 October 2026**. SMS, voice and push sending
  continue as **AWS End User Messaging**, and email as SES. Build on the End User Messaging APIs (`pinpoint-sms-voice-v2`,
  and push through SNS or End User Messaging push), never on Pinpoint campaigns or templates. Pinpoint's own OTP APIs
  (`SendOTPMessage`) belong to the retiring surface: do not use them. **Verify the date and the exact scope with AWS
  before building.**
- **Israeli SMS.** Whether Israel requires alphanumeric sender ID registration, whether that ID must be pre-approved,
  and how deliverability compares with Twilio for OTP to Israeli carriers: **UNCONFIRMED.** Check the End User Messaging
  "supported countries" table and test on the desktop with real Israeli numbers before switching. Israel's anti-spam law
  requires prior consent for marketing; security messages (OTP) are transactional. Alphanumeric senders cannot receive
  replies (STOP handling falls to us). For **US** numbers (parents), AWS, like Twilio, requires 10DLC brand and campaign
  registration or toll-free verification, which takes weeks.
- **SES production access.** New accounts start in the sandbox: verified recipients only, about 200 messages a day.
  Production access is requested per region with a use-case description. Use configuration sets with event destinations
  (SNS or EventBridge) for bounces, complaints and deliveries; that is also the `getDelivery` store. Terraform: SES needs
  Easy DKIM (three CNAMEs) and a custom MAIL FROM domain for SPF alignment, while `modules/mail-records` is written for
  Postmark's `pm-bounces` return path. That needs a change.
- **Hebrew and RTL.** SES is UTF-8 throughout. Its stored templates use Handlebars-style variables, but our adapters
  already render from config template maps (`POSTMARK_TEMPLATES`, `TWILIO_TEMPLATES`, T-0041). Keep rendering in our
  adapter (`{en, he}` per template, `dir="rtl"` and `lang="he"` in the HTML) and send fully rendered content; that is the
  drop-in path and avoids SES template limits. SMS in Hebrew is UCS-2 (70 characters a segment), so OTP copy should stay
  short. WhatsApp templates are approved by Meta per language, so the Hebrew ones need approval too.
- **Push.** The Expo token issue above is the one real migration cost. Expo's service is free and works; it is not
  urgent.
- **Idempotency.** None of SES, End User Messaging or SNS takes an idempotency key. The port contract ("a replayed send
  returns the first delivery") stays our adapter's job, as it is for Twilio (`twilio/twilio.ts:40`).

### 6.3 Per-port default and T-0041
Recommended defaults: email **SES**, SMS **End User Messaging**, WhatsApp **End User Messaging Social**, push **Expo now,
SNS later**, OTP **AWS self-managed** (or Twilio Verify), org SSO **WorkOS**, KYC **the bank's plus an optional vendor**,
storage **S3**. Everything else stays with its domain partner.

T-0041 binds `PROVIDER_FUNDING=sim|stripe` (Stripe for funding **and** billing together) and
`PROVIDER_NOTIFY_SMS|EMAIL|PUSH` to Twilio, Postmark and Expo. Proposed change (P10, not done here): add values `ses`,
`eum-sms`, `sns` and `eum-whatsapp`; make the AWS values the documented production choice; keep the vendor values as
options; leave `stripe` selectable but unused, with the three billing flags off (T-0736). The AWS sets take only plain
values (region, configuration set, sender identity or origination identity, the template map), never secrets. The
"all-there-or-refused" boot rule applies unchanged. A **default** in AGENTS.md's sense ("no fallback secrets") is still an
explicit `PROVIDER_*` choice in Terraform, not a code fallback.

---

## What this review did not do
It did not edit ADR-018, any card, any code or `specs/tasks/README.md` (no cards were added; P1 to P12 are proposals). It
did not call Crowded's API, sandbox or MCP tools, or any AWS or vendor API. The 2026-11-16 transcript is not in the
repository, so its lines are paraphrases. Everything OWNER-REPORTED (Ezra's card, Daniel's nesting remark, the 2026-12-02
WhatsApp answer) should be added to `docs/vendors/crowded/README.md` by a person, with dates. The AWS statements rest on
knowledge to June 2026 and are marked where uncertain.
