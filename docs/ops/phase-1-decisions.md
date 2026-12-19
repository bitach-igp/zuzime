# Phase 1: what needs a decision, what is assumed, what can be built now

Written 2026-11-30 after cards T-1101 to T-1105, T-1109, T-1110 and T-1113 were built and merged (all behind flags that are off in production). Source: the founder's phase 1 notes, `docs/ops/phase-1-gap-analysis.md`, the decision lists in those PRs. Nothing here is legal advice and nothing was checked with a bank, Crowded or counsel.

## D. Decided 2026-12-07

The owner (founder) decided these in chat on 2026-12-07. Each is recorded in the card or cards named.

Approved as recommended ("yes to all B and R"):
- **B1** T-0066's consent gate sits behind a new flag `legal.consentRequired`, default false, turned on after T-0062 ships and the seed accepts the documents. (To be recorded in T-0066 when it is built (branch claude/t-0066-consent-gate). The flag is not yet in `config/flags.json`.)
- **B2** A hosted card load requires both its flag and `funding.ach`. Noted in T-0714.
- **B3** T-0771 slice 4 is closed. Nothing changes in the provider-name consumers, because the provider string is the `ops.external_ref` key. Noted in T-0771 and T-1026.
- **R1** The custom GitHub OIDC subject template is accepted; T-0074 builds it.
- **R2** The store reviewer signs in on staging with a real WebAuthn passkey adapter plus the simulated OTP, no bypass, on a separate rpId `staging.zuzime.com`. T-1175 and `docs/ops/t-1175-review-signin-design.md`.
- **R3** Per-diem moves go through the chapter checking account as a book payment (checking to per-diem, per-diem to checking). There is no direct per-diem to per-diem move. Crowded is still to confirm in writing. T-1115, T-1161, T-1163, T-1148.
- **R4** Crowded webhooks for per-diem accounts plus a backfill by listing (ACH debit and return events were not observed in the probe). T-1115, T-1143, T-1144, T-1161.
- **R5** T-0748 is retired as written (STATUS: RETIRED 2026-12-07, superseded by the ADR-019 design). For per-diems, a rejected owner is closed and reissued. Open: whether Crowded accepts a PATCH on a Failed contact (Q63/Q74). T-0748, T-1162.
- **R6** Each institution, and Zuz's own nonprofit, is its own master (ADR-019 decision 1). Kyle's "one sub-account per yeshiva" remains a Crowded question (K1). T-1106, T-1107.

Recorded from earlier sources (not owner answers of 2026-12-07):
- **T-0747** is closed (DONE). Recorded 2026-12-07 from the 2026-12-03 decision (phase-1-rollout-plan.md:61). Row A1 below is marked decided on the same basis.
- **Row A6** reads "Accepted in part, superseded in part by ADR-019", per docs/adr/ADR-018.md:3.

Owner answers to the open questions:
- **O1** (T-1114 phase-1 scope): option (b). Phase 1 includes send/receive AND the per-diem wallet and card, following Crowded's structure. It depends on Crowded's answers. Money flags stay off until each is approved. T-1114 and `docs/ops/phase-1-rollout-plan.md` (D3).
- **O2** (T-0737 membership fee): waived for now and set to 0, so the charge is skipped. A zero fee means no charge is attempted; the card that builds it must skip, not post a zero journal. T-0737, T-1145.
- **O3** (REQ-CRD-005 spend controls): option (ii). Controls are limited to freeze, notify and report for now; a per-member just-in-time float may come later once tested. T-1147, T-0726, T-0760, ADR-019 open questions.
- **O4** (T-1106 b/d/e): "not every send is strictly a donation, but funding should be valid for tax-exempt purposes. We don't officially allow onboarding without an organization." Sends need not be donations, but money entering must serve a tax-exempt purpose. There is no fallback category, because a person without an organization is not onboarded. Caps were not decided. T-1106, T-1107, T-1108.
- **O5** (T-1112 a/c): keep copies of onboarding evidence documents (not references only). Follow-on (not decided): keeping copies needs a retention and deletion policy (counsel). T-1112, T-1103.
- **O6** (ambassador pay): NOT answered. The interim assumption B1 below (no pay) stands.
- **O7** (T-1146): Zuz's operating account is at Crowded.
- **O8** (T-0686 card disputes): case only. A dispute event opens and updates an `ops.case`; no money moves on the event; any correction is proposed and approved by finance from the case. T-0686 is READY.

## E. Decided 2026-12-10

The owner answered these in chat on 2026-12-10. Each is recorded in the card named.

- **E1** (T-1273, what a funder pays for): answer (a). "Membership" stays the product word for a later billing decision. Only the two "not available yet" promises are reworded; the rest of the funder copy stays. T-1273 is buildable as one card (no split).
- **E2** (T-1183, the send wizard's three interim rules: both flags; all five fields on every send at any amount; `POST /transfers` only): the owner did not ask to change them, so they stand as built, and added one ask: when the sender sends again to a recipient they have sent to before, the wizard prefills the required fields with the previous values (the sender can still change them). The prefill gets its own card.
- **E3** (T-1183 OPEN 2 / T-1106(c), a recipient who fits no category): allow it as a plain transfer. `other` stays accepted and the send goes through as an ordinary transfer with no donation treatment. Counsel may still overrule this on tax or charity grounds (T-1106).
- **E4** (T-1206, the age before an unclear hedged conversion opens an ops case): 1 hour, as assumed (`FX_UNCLEAR_CASE_AFTER_MS`).

## F. Decided 2026-12-11

- **F1** (T-1430 OPEN QUESTION 1, where a hosted load pays into and whose contact pays): "Institution chapter", as recommended. The payment page pays into the paying member's institution chapter (ADR-019 consequence (f)), and the payer's Crowded contact is the per-diem account owner's contact (`member-account`, `CrowdedPerDiemAccounts`), never the retired `FundingAccountPort`. Recorded in T-1450.
- **F2** (T-1460 OPEN QUESTION 2, the hosted payment page lifetime): "Use 24 hours" (owner, 2026-12-12), as recommended. Production sets `CROWDED_PAGE_TTL_MINUTES=1440`, with the Terraform go-live gate (T-1453 gate 4), before `wallet.enabled` turns on for hosted loads. The code default stays: unset means nothing expires. Recorded in T-1460.
- **F3** (T-1470 OPEN QUESTION 1, how far back the hosted-load reconciliation looks): "Extend to 120 days" (owner, 2026-12-13, in chat). `RECON_WINDOW_MS` goes from 30 to 120 days, so card chargebacks (about 120 days) and ACH returns (about 60 days) on hosted loads are caught; the cover in `us-banking-recon` and the after-expiry watch follow it. The read cap goes from 1,500 to 4,500 a market a night (owner, 2026-12-13, in chat: "Use 4500 and build"), with the 05:45 IL stop added on review. Recorded in T-1477.
- **F4** (T-1480 OPEN QUESTION 1, the ACH hold days for hosted loads): "3 is fine" (owner, 2026-12-13), replacing the same day's "2 days" after review noted that Crowded says a payment can turn `Returned` after `Succeeded` for "several business days" and the simulator holds 3. Staging and prod tfvars set `crowded_ach_hold_days = 3` (`CROWDED_ACH_HOLD_DAYS=3`); the Terraform variable and the config keep no default. Recorded in T-1480; wired by T-1480.
- **F5** (T-1480 OPEN QUESTION 4, Stripe in Terraform's `provider_funding`): "Remove in a later card (Recommended)" (owner, 2026-12-13). T-1480 keeps `stripe` allowed; a follow-up removes the option and the `stripe-*` containers. Recorded in T-1480; wired by T-1522. Follow-up card: **T-1522** (CODED 2026-12-13, after T-1480): `provider_funding` allows `sim` and `crowded` only; `adapter_secrets.stripe` and the three `stripe-*` containers go (never applied, nothing destroyed); the app's Stripe adapters stay.
- **F5a** (Stripe after F5, and T-1522 OWNER QUESTION 1, whether the app-side Stripe code also goes): "we can keep the Stripe billing code, turned off." (owner, 2026-12-13). The Stripe billing code stays in the repository, off: the Stripe `funding` and `billing` adapters, `PROVIDER_FUNDING=stripe` in the app config, the registry's Stripe binding, `MembershipService`, the dormant `DunningService` and `/hooks/stripe` wiring, and the Stripe sandbox suite. `billing.stripe`, `billing.applePay` and `billing.googlePay` stay default-off in `config/flags.json` (unchanged; turning any of them on is the owner's call). T-1522 removes only the Terraform funding wiring (the `stripe` choice of `provider_funding`, `adapter_secrets.stripe`, its `provider_secrets` line and the three `stripe-*` containers), so no deployed environment can select Stripe; it changes no code in `apps/` or `packages/`. Recorded here only: T-1522's body already assumes this answer ("Recommended default: keep it").
- **F6** (who bears an ACH return after the money was released: Crowded README questions 34 and 46, ADR-018 open question, ADR-019 item 4, T-0742): "we won't take the loss. I guess the org has to cover the minus" (owner, 2026-12-13). Zuz does not absorb it: the shortfall falls on the institution (the org) whose chapter the load paid into. Today `load_returned_after_release` opens a case and moves nothing; how the org is charged is not built, and it needs the institution's written agreement (T-1453 gate 6) to say so and counsel to confirm. Until both exist, hosted loads stay off. Still to confirm with Crowded: whether the chapter account can go negative (question 46).
- **F7** (T-1453 OWNER QUESTION 3, the flag for go-live gate 9): "use the recon-only switch for gate 9" (owner, 2026-12-13), as recommended. A new flag `institutions.usBankingRecon`, default off, read only by `us-banking-recon`, which runs when it or `institutions.usBanking` is on; `us-funding-sweep` (which moves money) and every other reader stay on `institutions.usBanking` alone, so turning on the vendor-to-ledger recon before `wallet.enabled` for hosted loads cannot start the US funding sweep. The flag is checked against the `institution-banking` simulator in prod like its siblings. Not decided by the owner: the card keeps the flag out of `MONEY_FLAG` (that only adds the money tag and the pentest and disclosure release gates; two-person approval and the simulator guard apply either way), and the owner confirmed: "keep it off the money-flag list" (2026-12-13). Recorded in T-1453 gate 9; card T-1520.
- **F8** (the fee authorization, ADR-019 decision 5; T-0749, T-1145, T-0737): "we should have the customer agreement recorded to allow us to deduct charges from their account and wire that up if it doesn't exist yet, though also turned off until we enable the monthly fee" (owner, 2026-12-13). Checked on `main` at 7d0bd437: no such record exists (`legal.consent` is generic terms consent with no account, and its documents gate every money route, so the agreement cannot be a `legal` document), no `PlatformChargePort` exists, and no code debits a customer's account for a fee (`org.fee_item` is paid by the member, `collectFeeBatchInUs` sends a payment page the funder pays; neither pulls). Sliced 2026-12-13 to be built dark behind ONE new flag, `billing.monthlyFee` (default off, owner Zvi, in `MONEY_FLAG`): a versioned agreement whose wording counsel supplies later (a placeholder version 1 that production refuses to accept), an insert-only authorization record whose account holder is a member enrolment or the institution (who is the customer and who signs is counsel's; the member path is built first). **Answered 2026-12-13 (owner): "Member level for now"**: the member signs the monthly-fee agreement for their own per-diem and is the one charged; the institution holder stays in the schema, unbuilt (T-1523 question 3). Counsel still confirms the wording and whether the nonprofit, as the account holder, must also sign. The build also has revocation as its own appended row, member routes to grant (step-up), read and revoke, the `PlatformChargePort` with its simulator, and `requireLiveFeeAuthorization` in front of the one call site that may write a platform charge. A fee of 0 (O2) is skipped before the authorization is read. Cards **T-1523 to T-1530**. Still blocked (not by this decision): the agreement wording and who must sign (counsel, T-0759 question 6, ADR-019 counsel item 3); whether Crowded needs its own mandate object or form and whether `platform-charges` may debit a per-diem account (Crowded README questions 49 and 57, ADR-019 Crowded item 2); the Crowded adapter, the charge workflow, its period and dunning (T-1145, T-0737 F2 to F4). `billing.wallet` (proposed in T-0737) is not created.
  - **Still open (owner), with defaults:**
    - A requirement row for the fee authorization (for example "No platform fee is charged without the member's live, recorded authorization; a revocation stops the next charge"), written with `club-requirements` (T-1523 question 1). Default **none for now**: the cards cite ADR-019 decision 5 and F8. If yes, a REQ row with an acceptance and a flag column, and its trace.
    - Should closing a member's account (T-1335) append an `account_closed` revocation (T-1524 question 2)? Default **yes, in a later card** that touches `wallet/closure.ts` (not cut yet); until then a closed member has no account to charge. If no, a closed member's authorization stays live on a closed account.
    - A per-diem closed and reissued for the same enrolment (R5): does the authorization carry over (T-1523 question 2)? Default **yes** (it names the enrolment, not the bank account). If no, a reissue appends a revocation and the member signs again; counsel may require that anyway (T-0759 question 6).
    - A new agreement version makes every older authorization not live until the member signs again (T-1524 question 1). Default **yes**. If counsel allows a notice-period rule instead, the live check changes to honour the older version for that period.
    - Staff revoke a member's authorization (reason `staff`) with a second approver (T-1529 question 1)? Default **not built**: the member revokes in the app and the schema already allows the reason. If yes, an approval-gated staff write is a new card.
    - The flag's owner: `config/flags.json` has `billing.monthlyFee` owned by **Zvi** (T-1523), while section B row 9 says new flags are owned by Kathleen. Default **Zvi as built** (row 9 is for non-money flags; this one is in `MONEY_FLAG`). If the owner says Kathleen, it is a one-line `config/flags.json` change, its own card.

## G. Standing rule 2026-12-13

- **G1** (the T-1472 and T-1473 money reviews, reviewer-money): **the `funding` binding must not move off `crowded`** while T-1476 is unbuilt. In practice `PROVIDER_FUNDING` (Terraform `provider_funding`, staging and prod) must not change from `crowded` in any environment that has set it, and `createRegistry`'s funding binding must not change. Why: `hostedReconCovers` checks the provider on a load's link, not the live binding, so after such a change `us-banking-recon` would still skip `payment_without_page` for Crowded-linked loads in the 30-day window while the hosted-load recon answers `not_crowded` and reads nothing: those payments would be reconciled nowhere. Not a go-live gate (on `crowded` the cover is right). Lifted when T-1476 merges. Recorded in T-1476.
  - **G1 lifts when T-1476 merges** (`hostedReconCovers` now takes the markets whose `funding` is bound to `crowded`, read once per `us-banking-recon` run). After that the binding may change, but only with both workers (the IL worker and the US worker) redeployed together: they run in separate processes, so during a rolling deploy that changes `PROVIDER_FUNDING` the cover and the hosted recon can disagree for one night.

## H. Decided 2026-12-19

- **H1** (the build the store reviewers get, rollout plan section 8 item 1, `docs/setup/mobile-release.md` sections 3 and 8): the `review` build (staging API, no bypass) is submitted to Apple and Google first. The `production` build is submitted for its own review after the `review` build is approved, so each store reviews two builds, not one build version. Release is under our control for both. Section 8 item 1 of the rollout plan reads this way.

## A. Only you, counsel or a partner can decide (not assumable)

| # | Decision | Why it cannot be assumed | What it blocks | What I do meanwhile |
|---|---|---|---|---|
| 1 | **DECIDED 2026-12-03 (recorded 2026-12-07 from phase-1-rollout-plan.md:61): the product is Zuz, the domain zuzime.com, the rename shipped in commits 3d557404, ece0b597, 72cabdb5 and 7cf2dbe5 (T-0747 DONE).** The product name (the rabbi's answer on "Zuzim"; ZuZ and Zuz appear in the notes and in T-0747) | The name goes into bundle ids, domains, store text and copy; once published it cannot change | T-0058 (bundle id, package name, domain), T-0059, T-0747 and every placeholder in the web site | Use no product name anywhere; placeholders stay |
| 2 | T-1106: the organization in the middle, donation classification, receipts (US and Israel), the fallback for a person who fits no category, the amount threshold for recipient context | Tax and charity law in two countries; ADR-018 says counsel must first answer what a nonprofit sub-account may hold (T-0758, T-0759) | T-1107 (ledger chain), T-1108 (receipts), turning on `phase1.recipientContext` | Every send stays an ordinary transfer; no donation wording anywhere |
| 3 | T-1112: evidence by category (IDF ID, enrolment or program letter), minors, Israeli ID types, who reviews, who stores documents, which KYC provider | Compliance and partner rules; Crowded banks entities only and has not said what an Israeli resident may use | The empty evidence list in T-1103 (no decision can be recorded until it is filled), real onboarding, `phase1.qualification` | Evidence list stays empty; flag stays off |
| 4 | T-1114: what ships in phase 1 and the launch gates (wallet, card, eSIM, insurance; bank approval; Crowded ILS timing; first cohort size) | Product and bank approvals | Every money flag turn-on | The launch checklist in the gap analysis is the draft |
| 5 | T-1115: put the 16 new questions to Crowded and record the answers | A person must contact Crowded; an agent session must not | T-1106(c), T-1107, T-1108, T-1112(e) | Questions are written and waiting |
| 6 | **Accepted in part, superseded in part by ADR-019 (per docs/adr/ADR-018.md:3).** ADR-018 ratification (Crowded as the member funding rail, no Stripe) and the cards waiting on it: T-0041 (Stripe and notification adapters by config), T-0043 (production boots on simulators only for flags-off ports), T-0066 (consent gate flag) | The ADR is "Proposed, owner to ratify"; the billing flags still default on while the ADR drops Stripe | The production binding for funding, billing without Stripe | Nothing money-moving is wired to production |
| 7 | Security and ops decisions raised in the SSO review: T-0072 (decided: the first Zuz admin lives only in the identity provider; no legal draft state), T-1118 (production wiring of `orgIdp.orgs` and `staffAlertEmail`), T-1125 (purge or TTL for SSO marker rows), T-1126 (link-flow hardening) | Security posture and operations | The staff SSO flag | Not touched |

## B. Assumed: I proceed on these defaults (all already built, reversible, none moves money)

| # | Assumption | Card | To reverse |
|---|---|---|---|
| 1 | Phase 1 launches with **no payment to ambassadors**: referral codes are attribution only. Any pay, tier or share of fees is decided in T-1111 with counsel before it is built | T-1110, T-1111 | A new card; nothing to undo |
| 2 | One referral code per active member, no separate ambassador role; admin read open to any staff role | T-1110 | Role check and a card |
| 3 | A sender learning that an invited number is already a member is acceptable (no new probe beyond the existing resolve route; capped at 10 invites a day) | T-1104 | Add an accept step on the invitee's side |
| 4 | Keep the public request-link preview (first name, last initial and amount to the link holder). Drop it if the edge or load balancer cannot stop logging the preview path | T-1109 | Drop the route; the page falls back to generic text |
| 5 | A capability that is off hides its choice on the "What do you want to do today?" screen; the seen flag is per device | T-1113 | Small UI change |
| 6 | A failed profile save never blocks sign-up ("Continue without it"); a field-level refusal does not offer a skip | T-1102 | Small UI change |
| 7 | Recipient context is written right after the transfer is created, not in the transfer's own transaction; agent intents and paid payment requests carry no context | T-1105 | Pass the context into `TransferService.create` (a card) |
| 8 | Qualification: `compliance` is the only role for queue and decision; the reviewer sees the free-text Israel connection (compliance-only); a member cannot reopen `rejected` or `verified`; six reason codes | T-1103 | Role, grant and UI changes |
| 9 | New flags are owned by Kathleen (as the existing ones), off in production and not money flags | all | Edit `config/flags.json` |
| 10 | The admin pages (`/referrals`, `/qualification`) get a navigation entry | T-1110, T-1103 | Remove the entry |

If you disagree with any row, say which; each is a small change.

## C. Buildable now without any decision (new cards, in this order)

These are the "before the flag goes on" items recorded in the merged PRs, minus anything that needs A:
- **T-1135** Anti-abuse and expiry sweeps for invites and request links: a cross-sender cap per phone, an opt-out list honoured before any text, and worker sweeps that expire old invites and links (sealed phones cleared).
- **T-1136** Wire the mobile client for request links and invites (`apps/mobile/src/api.ts`, the deep-link entry, the invite button).
- **T-1137** Referral follow-ups: code rotation and revocation, a "My referral code" screen, admin list pagination aggregated after the page is chosen.
- **T-1138** The profile step for members with a restored session (a home-level check for an unset profile).
- **T-1139** Admin navigation entries for `/referrals` and `/qualification`.

Not buildable yet (waits on A): T-1107, T-1108, T-0058, T-0059, T-0060 (human-gated), anything that turns a flag on.

## Not verified anywhere
Nothing was rendered on a device; all Hebrew copy is unreviewed; no vendor sandbox was used.
