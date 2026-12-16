# Phase 1 rollout plan: from today to an approved store build

Written 2026-12-02 from the repository at `origin/main` (7fab3ec and later), `docs/ops/deploy-readiness.md`,
`docs/ops/phase-1-decisions.md`, `docs/ops/phase-1-gap-analysis.md`, ADR-019 and the 2026-12-02 team call
(`docs/vendors/crowded/README.md`). It is a plan, not a decision record: every "decide" row is the owner's.
Card status was read from the index and the commit log on 2026-12-02; check a card before starting it.

Not checked here: current App Store and Google Play policy text, review times, and enrolment lead times. Every store
statement below is from memory of the published rules and is marked **verify**. Nothing was rendered on a device.

## 1. The goal and the rule

**Goal.** A phase 1 build of the member app that is approved by Apple and Google and installable by an invited
first cohort, with every money feature switched on only when its own gate has passed.

**Rule.** Work only items on this page, in the order on this page. Anything else goes to the parking list (section 9)
and waits. A card is "on the path" only if section 5 lists it.

**The two tracks.** They run in parallel and meet only at the flag flip.

| Track | What it gets us | Depends on | Who |
|---|---|---|---|
| **A. Ship the app** | A signed iOS and Android build, a live staging, store accounts, listings, review passed, released to a closed cohort with money flags off | Our code and our accounts. Nothing from Crowded, the bank or counsel | Zvi plus the agent pipeline |
| **B. Turn money on** | `wallet.enabled`, `p2p.enabled`, card, donation receipts, per-diem funding | Crowded written answers, i3 bank approval, counsel, a KYC provider | Ezra, Kathleen, counsel |

The point of the split: **store approval does not wait for the bank.** A build can be approved and held, then
released when a gate passes. Track B decides what the cohort can do on day one, not whether we can get into the store.

## 2. What "phase 1" ships (recommendation; owner decides, D3)

Source: T-1114 (needs owner decision), phase 1 notes, the 2026-12-02 call ("Zuz 1.0").

- **On from day one (no money moves):** sign-up and sign-in with passkey, consent and legal screens, profile, the
  "What do you want to do today?" screen, recipient invites and request links, referral attribution, help, settings,
  account closure.
- **On when its gate passes:** add money, wallet, send to a person, per-diem card, donation receipt.
- **Off in phase 1:** eSIM, insurance, concierge, Stripe billing, the assistant (MCP) surface, WorkOS staff SSO,
  Hebrew polish beyond what exists. They stay built and dark.

## 3. Where we are today (read from the repo, 2026-12-02)

| Area | State | Evidence |
|---|---|---|
| Member app screens | Built against simulators, 23 screens recorded | `handoff/done/`, `tools/screenshots/` |
| Release pipeline (build, deploy, smoke, alarms, secrets, mail records, legal pages, web site) | Merged: T-0040 to T-0057, T-0061, T-0062 | commit log |
| **Mobile release plumbing (T-0058)** | **Not built.** No `ios.bundleIdentifier`, `android.package`, associated domains, `eas.json`, build workflow or `docs/setup/mobile-release.md` | `apps/mobile/app.json` has none of them |
| **Native bindings (T-0059)** | **Not built.** Passkeys are WebAuthn on web or seeded in dev, the session lives in localStorage, device facts and push registration are unbound. "A store build cannot ship on a browser shim" | `apps/mobile/README.md`, the card |
| **Staging acceptance (T-0060)** | **Not done.** Nothing has been deployed from nothing and recorded | no `docs/ops/staging-acceptance.md` |
| **Prod trust split (T-0070)** | **Not built.** Any workflow, a pull request's included, can reach the prod deploy role | the card |
| Production boots with money flags off (T-0040, T-0043) | Merged | commit log |
| Phase 1 features (T-1101 to T-1105, T-1109, T-1110, T-1113, T-1135 to T-1139) | Built, dark behind flags | autopilot log |
| Money design | ADR-019: bank first, per-diem under an institution, fees as platform charges. Per-diem cards T-1159 to T-1165 in progress | ADR-019, task index |
| Real vendor contact | **None against Crowded's sandbox** except dated probes. Everything above ran on simulators | team call 2026-12-02, README |

So the critical path for the store is **T-0058, then T-0059, then a real device build**, not the vendors.

## 4. Decisions needed first (owner; nothing below can start without D1 and D2)

| # | Decision | Recommendation | Blocks |
|---|---|---|---|
| **D1** | **DECIDED 2026-12-03.** The product is **Zuz**. The launch domain is **zuzime.com**. Proposed identifiers, to confirm before T-0058 is built because they cannot change after publish: iOS bundle id and Android package `com.zuzime.app`, URL scheme `zuz`, API at `api.zuzime.com`, legal pages and the `.well-known` files on `zuzime.com` | Confirm `com.zuzime.app` (reverse of the domain) | T-0058, store accounts, listing, privacy policy URL |
| **D2** | **DECIDED 2026-12-03.** The publishing entity is **ZuZ LLC**. Still to confirm with counsel: that the LLC, not the foundation, should be the app publisher and the party Crowded and i3 contract with, given the foundation holds the donations. **Verify:** Apple expects financial apps to be submitted by the entity providing the service | One organization account on each store under ZuZ LLC | Store enrolment, the longest lead time on Track A |
| **D3** | **DECIDED 2026-12-07 (O1, option b): phase 1 includes send/receive AND the per-diem wallet and card, following Crowded's structure; it depends on Crowded's answers and money flags stay off until each is approved.** What ships (section 2) and whether the first release is closed (invite only) | Closed cohort, money flags off, manual release after approval | Review notes, the listing |
| **D4** | How a reviewer sees the money features. Options: a review account on staging pointed at sandbox or simulator, or a per-account flag override in production. Today flags are global (`config/flags.json`) and there is no per-account override that I found | A review build against staging with the simulators on, plus plain review notes. Needs an engineering answer on overrides before we promise anything to Apple | The submission |
| **D5** | Who has the Apple and Google accounts and the AWS and GitHub admin roles on the launch day | Named people, two for each | Everything in W1 and W3 |
| D6 | Soft-launch date. The call said "by December 31" and "January 1" and marked it unresolved | Treat 2026-12-31 as the target for "approved and released to a closed cohort", not for money flowing (section 7) | Planning only |

## 5. Workstreams, in order

Legend: **P** = agent pipeline (card, test first, review, merge). **H** = a person; the agent cannot do it.

### W0. Decide and enrol (this week; long lead times run in the background)

| # | Item | Who | Done when |
|---|---|---|---|
| 0.1 | Confirm the bundle id in D1; answer D5 (D1 and D2 are decided) | H | Recorded in a short ADR or in `phase-1-decisions.md` |
| 0.2 | Apple Developer Program, organization enrolment (needs ZuZ LLC's legal name, a D-U-N-S number that matches it, a website on zuzime.com and a zuzime.com e-mail; **verify** lead time, often a week or more) | H | Team id exists, App Store Connect access for two people |
| 0.3 | Google Play Console, organization account (identity verification; **verify** the testing requirements for new accounts) | H | Console access for two people; developer identity verified |
| 0.4 | Domain bought and pointed at the web bucket; real root e-mails for the staging and prod AWS accounts (T-0057 refuses `.example`) | H | `docs/setup/domain.md` steps done |
| 0.5 | GitHub environments `staging` and `prod` with required reviewers; AWS: `bootstrap`, `envs/shared`, three repository variables | H | `docs/setup/release.md` |

### W1. A real staging (P and H)

| # | Item | Who | Done when |
|---|---|---|---|
| 1.1 | **T-0070** per-environment CI roles so prod is reachable only from the prod job | P | The card's check: a `pull_request` run cannot assume a prod role |
| 1.2 | Generate and load secrets with the T-0056 tool (`docs/setup/secrets.md`); WorkOS stays out | H | Secrets exist, none printed |
| 1.3 | **T-0060** staging acceptance: deploy from nothing, smoke suite green, one sign-in, one add-money, one P2P send against the simulators from a development build, a webhook delivered, a worker kill and recovery, an alarm fired on purpose, a restore drill | H with P writing the record | `docs/ops/staging-acceptance.md` filled with commands and results |
| 1.4 | Staging serves the API the device build will use (a stable HTTPS URL) | H | Smoke green, URL recorded |

### W2. The mobile build (P; the critical path)

| # | Item | Who | Done when |
|---|---|---|---|
| 2.1 | **T-0058** reverse-DNS ids from D1, associated domains (`webcredentials:`, `applinks:`) matching the files T-0048 serves, `assetlinks` fingerprint input, `eas.json` profiles (development, preview, production), per-environment config, `mobile-build.yml`, `docs/setup/mobile-release.md` | P, after D1 | Card tests pass; `eas build` produces a signed artifact for each platform (H runs it once with the store credentials) |
| 2.2 | **T-0059** native passkeys with the RP domain, secure token store, device facts, push registration and removal on sign-out, deep links. **Highest technical risk on the page:** passkeys need a development build, a real device and the associated-domain files live on the domain | P, after 2.1 | Card tests pass; sign-in with a passkey works on one real iPhone and one real Android phone (H) |
| 2.3 | A device pass of the phase 1 screens (sign-in, consent, profile, intent screen, invites, request link, settings, close account), including Dynamic Type and Hebrew RTL | H | A short list of defects, fixed by P |
| 2.4 | TestFlight internal build and Play internal testing build installed by the team | H | Both installed, signed in, no crash on the first run |

### W3. Store readiness (H with P drafting)

| # | Item | Who | Notes |
|---|---|---|---|
| 3.1 | Privacy policy and terms live on the domain (T-0048 pages) with the real entity and contact | H, P drafts | Counsel reads them. The URL goes in both listings |
| 3.2 | **Account deletion in the app.** The close-account flow exists (T-0526, `app/settings/close.tsx`); confirm it also deletes or anonymises the account and say so in the listing. **Verify** the store rule on in-app deletion | P checks, H confirms | A reviewer can find it in two taps |
| 3.3 | Apple privacy "nutrition label" and Google Data safety form, filled from what the app actually collects (identity, phone, device id, push token, financial info, contacts if used) | H, P drafts a table | One source table in `docs/setup/mobile-release.md` |
| 3.4 | Sign in with Apple parity if any social login is on (ADR-004: built, `auth.social.enabled` off). Keep it off in phase 1 and passkey-first | P | Fewer review questions |
| 3.5 | Export compliance (encryption declaration), age rating, content rights, category (Finance) | H | Answers recorded |
| 3.6 | **Financial-services declarations.** Google asks financial apps to declare features and licensing; Apple has rules for money-transfer apps. **Verify** both. The answer depends on D2 and on counsel (T-0759, T-1106) | H with counsel | A written position per store before submission |
| 3.7 | Listing: name, subtitle, description, keywords, support URL, screenshots at the required sizes. The recorder (`tools/screenshots`) takes real views; Hebrew and English | P produces, H approves | Screenshots from staging, no simulator-only labels |
| 3.8 | **Review notes and a review account.** Plain explanation of the product, how to sign in (a passkey cannot be entered by a reviewer, so give a review path), what is on and what is off, and the contact for questions (D4) | P drafts, H owns | Reviewer can reach every phase 1 screen without us |
| 3.9 | Remove anything a reviewer could call a dead end: a button for a switched-off feature, "coming soon" copy, placeholder names. **Verify** the rule on hidden or dormant features and on minimum functionality | P | The capability gate (T-1113) already hides off features; recheck every screen |
| 3.10 | eSIM, insurance and any in-app purchase of digital goods: keep off. If they return, **verify** the in-app purchase rules first | owner | Not in phase 1 |

### W4. Submit and iterate

| # | Item | Who | Done when |
|---|---|---|---|
| 4.1 | TestFlight external group and Play closed testing with the cohort | H | The cohort installs and signs in |
| 4.2 | Submit to App Review and Play review with **manual release** chosen | H | Both in review |
| 4.3 | Answer rejections the same day. Each rejection becomes a one-line entry in a `docs/ops/store-review-log.md` and a fix | P and H | Approved on both, release held |
| 4.4 | Release to the closed cohort | H | Cohort members are signed in |

### W5. The money gates (Track B; owners other than P)

A flag flips only when its row is fully ticked. Source: `docs/ops/phase-1-gap-analysis.md` launch checklist, ADR-019,
`docs/vendors/crowded/README.md`.

| Gate | Needs | Owner | Status |
|---|---|---|---|
| Crowded production account and IT contact | Production keys, base URL, a named IT contact (the call named Kyle and Daniel). The sandbox is reachable with our key since 2026-12-06 (README probe block). | Ezra, Zvi | Open (sandbox done) |
| Crowded answers in writing (README Q49 to Q76, ADR-019 section 7) | Per-diem endpoints, fund holding, returns and reserve, white-label terms, platform-charges, receipt API | Ezra | Open; all second-hand today |
| i3 bank approval of the structure | Crowded sends the checklist once compliance confirms | Crowded, Ezra | Open; a launch gate (T-1114) |
| Counsel | Section 25F and what a donor may claim, whether the foundation qualifies, whose money is in a sub-account, fee authorization, closure | Ezra | Open; none of it verified |
| Individuals outside an institution | Compliance answer (ADR-019 consequence (e)) | Crowded | Open; the main Phase 1 gap |
| KYC | A provider or the bank's own (T-1112) | Owner | Open |
| Israeli rails | ILS wallets and payouts | Crowded | No date; do not promise shekels in phase 1 |
| Wallet confirmation | `wallet.enabled` confirmed for the first partner | Owner | Open |
| Engineering to turn on | T-1159 to T-1165 per-diem, T-0737 platform charges, T-1107 and T-1108 receipts, the Crowded adapter against the real sandbox, T-1114 checklist | P | Several waiting on the rows above |

## 6. Calendar (target; D0 = 2026-12-02)

| Window | Track A | Track B |
|---|---|---|
| **Dec 2 to 5** | D1, D2, D5 decided. W0 started: enrol Apple and Google, buy the domain, GitHub and AWS setup | IT call with Daniel and Kyle: white-label terms, production account, written answers requested (sandbox already works) |
| **Dec 6 to 12** | T-0070; staging up (1.2 to 1.4); T-0058 merged | Counsel engaged on 25F and the foundation |
| **Dec 13 to 19** | T-0059 merged; first signed builds on two real phones (2.4); T-0060 recorded | Crowded sandbox run against our adapter begins |
| **Dec 20 to 24** | Device pass (2.3); listing, labels, review notes (W3); TestFlight external, Play closed testing | i3 checklist received |
| **Dec 25 to 31** | Submit (4.2) by about Dec 24 to 26 so a rejection can still be answered; approval held for release | Gate status review on Dec 29 |
| **Jan 1 onward** | Release to the closed cohort (4.4) | Flip each flag as its gate completes |

Review times and enrolment lead times are **verify** items; the plan assumes they can eat a week.

## 7. Reality check on the December 31 target

- Track A can plausibly reach "approved and released to a closed cohort" by Dec 31 **if** D1 and D2 are decided this
  week and the Apple organization enrolment is not slow. The largest technical risk is native passkeys (T-0059).
- Track B will probably **not** be complete by Dec 31: the bank checklist, counsel, ILS rails and the written Crowded
  answers have no dates. So "soft launch" on Dec 31 should mean the app is in the store and the cohort can sign up,
  not that money flows.
- If the owner needs money flowing on Dec 31, the only route is a smaller scope (USD only, institution-funded,
  per-diem) and it still waits on i3 approval. Say so before we commit to the date.

## 8. Definition of done for phase 1

All of:
1. Apple and Google both approved the same build version; release is under our control.
2. Staging acceptance recorded green (T-0060) and a production deploy done once with the smoke suite green.
3. The closed cohort signs in with a passkey on iPhone and Android, completes the profile, and can use every phase 1
   screen that is on; nothing a user can tap is dead.
4. Every money flag is off, or on with its W5 row ticked and a second person's sign-off.
5. Privacy policy, terms, labels and data-safety answers match what the app collects.
6. A rejection log and a rollback path exist (T-0050 deploys by tag).

## 9. Parking list (not now; do not start without moving it into section 5)

WorkOS staff SSO and its follow-ups (T-1127 to T-1134, T-1117 to T-1119, T-1125, T-1126: the code is dark and the
README lists them); branding and white-label design (Q76; ask only); 990 and tax-receipt filing (phase 2);
Crowded MCP and our assistant surface; eSIM, insurance, concierge; Stripe (dropped for billing, 2026-12-02);
ILS and FX; physical card artwork; the T-0771 slice 5 decision; further Hebrew polish; new screens not in section 2.

## 10. Operating rules for the pipeline

- One card per commit and per PR; the card names its files. Cards for this plan are cut with `club-task-slicer`; the
  privacy-label source table (3.3) and the reviewer path (D4) are in `docs/setup/mobile-release.md` sections 7 and 8
  (T-0058, T-1175). Store readiness was cut on 2026-12-08 as T-1260 to T-1269: account deletion (3.2: T-1260 entry,
  T-1261 erasure), listing text and screenshots (3.7: T-1262, T-1263, T-1264 waiting on staging), review notes (3.8:
  T-1265), the dead-end sweep (3.9: T-1266 to T-1268) and the store review log (4.3: T-1269).
- A card is merged only on green CI at the exact head and an independent review. A person confirms anything that
  touches a store, AWS, Crowded or a flag.
- An agent session does not contact Crowded, Apple, Google or counsel and does not put a secret in the repository.
- Each Monday: update section 3 and section 5 statuses in one commit, and re-read section 7.
