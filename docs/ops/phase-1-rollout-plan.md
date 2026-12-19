# Phase 1 rollout plan: from today to an approved store build

Written 2026-12-02 from the repository at `origin/main` (7fab3ec and later), `docs/ops/deploy-readiness.md`,
`docs/ops/phase-1-decisions.md`, `docs/ops/phase-1-gap-analysis.md`, ADR-019 and the 2026-12-02 team call
(`docs/vendors/crowded/README.md`). It is a plan, not a decision record: every "decide" row is the owner's.
Sections 3, 5 and 6 were refreshed on 2026-12-16 (T-1652) from `git log origin/main` at 20080ee9 and the card files;
the other sections are as written on 2026-12-02. T-1703 (2026-12-19) then brought up to date the rows that the cards merged
since (T-1632, T-1687 and T-1691 to T-1701) changed; every other row is as of 2026-12-16. Check a card before starting it.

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
  account closure. While every money capability is off, Home shows no money surface and the "What do you want to do
  today?" screen is skipped, never shown with zero choices (T-1696).
- **On when its gate passes:** add money, wallet, send to a person, per-diem card, donation receipt.
- **Off in phase 1:** eSIM, insurance, concierge, Stripe billing, the assistant (MCP) surface, WorkOS staff SSO,
  Hebrew polish beyond what exists. They stay built and dark.

## 3. Where we are today (read from the repo on 2026-12-16, `origin/main` at 20080ee9)

| Area | State | Evidence |
|---|---|---|
| Member app screens | Built against simulators, 23 screens recorded | `handoff/done/`, `tools/screenshots/` |
| Release pipeline (build, deploy, smoke, alarms, secrets, mail records, legal pages, web site) | Merged: T-0040 to T-0057, T-0061, T-0062 | commit log |
| **Mobile release plumbing (T-0058)** | **Merged** (#480, 2026-12-03): reverse-DNS ids, EAS profiles, associated domains, `mobile-build.yml`, `docs/setup/mobile-release.md`. The signed `eas build` per platform and the store accounts are person steps | commit log, `docs/setup/mobile-release.md` |
| **Native bindings (T-0059)** | **Sliced** into T-1250 to T-1259 (#612). T-1250 to T-1258 are merged (#617, #623, #625, #934, #627, #631, #616, #628, #632). **T-1259, the real-device checks (a desktop handoff), is the open part** | card STATUS lines, commit log |
| **Staging acceptance (T-0060)** | **The record exists; nothing is recorded in it.** `docs/ops/staging-acceptance.md` (T-1687, #1173) is the ordered list of steps, 17 of them, from a deploy from nothing to the restore drill. Every `Result:` line reads NOT RUN until a person runs the step, so T-0060 stays open | `docs/ops/staging-acceptance.md`, T-1687 STATUS line |
| **Staging deploy** | Release runs deploy staging. T-1561 (#1020), T-1563 (#1021), T-1564 (#1022) and T-1499 (#1029) changed the staging deploy and smoke checks and are merged; a green staging release after all four is not recorded in the autopilot log, and each card's STATUS line says what is checked at the next staging release. The passkey leg on staging is T-1214 (#590, merged); its STATUS names what a store review still needs: the app ids in `apps/web/src/app-ids.ts` (T-0058, H), T-0060, the `auth_android_apk_key_hashes` setting, and native passkeys in the app (T-1252 merged, T-1259 open) | autopilot log rows for those cards, card STATUS lines |
| **Prod trust split (T-0070)** | **Merged** (#479, 2026-12-03); the roll-out steps are in `docs/setup/release.md` | commit log |
| **Store readiness (T-1260 to T-1269, cut 2026-12-08)** | T-1260 to T-1263 and T-1265 to T-1269 merged (#614, #626, #629, #624, #630, #615, #619, #621, #613). **T-1264 (store screenshots) is waiting** on staging and a person, as its STATUS says. The review-account sign-in path (T-1175) is done through T-1210 to T-1214 | card STATUS lines, autopilot log |
| Production boots with money flags off (T-0040, T-0043) | Merged. A registry test pins that every money flag defaults off in production and that the flags on by default equal an explicit allow-list (T-1694, #1190) | commit log, `apps/api/src/flags/registry-pins.test.ts` |
| **Sign-in in production (T-1176, T-1692, T-1700)** | A production process is required to bind a non-simulated one-time-code leg and the real passkey leg. `PROVIDER_AUTH_OTP` set to `eum-sms` binds the SMS leg over End User Messaging (T-1692, #1194; follow-ups T-1700, #1200); staging keeps the simulated code (R2). Migrations `identity/0019` and `identity/0020` were applied on a fresh Postgres by the desktop checker (PASS, 2026-12-19). A real SMS send through the AWS account is not recorded | `docs/setup/notify-aws.md` ("Sign-in codes"), `handoff/done/T-1692-otp-challenge-apply.md`, `handoff/done/T-1700-otp-start-release-apply.md` |
| **KYC in production (T-1695)** | In production the KYC routes, the decision webhook and the application of stored decisions are available only through a non-simulated KYC adapter, and Home shows no identity banner while the surface is closed (#1193). The provider itself is a W5 row | T-1695 card, commit log |
| Phase 1 features (T-1101 to T-1105, T-1109, T-1110, T-1113, T-1135 to T-1139) | Built, dark behind flags. With every money capability off, Home shows no money surface and the first-time choice screen is skipped, not shown empty (T-1696, #1192) | autopilot log, `docs/ops/dead-end-sweep.md` |
| **Site pages and store assets (T-1691, T-1697, T-1698, T-1701)** | The site has a `/delete-account` page, every listing address on the product origin is a built route, and only `terms` and `privacy` are required for the web build (T-1697, #1199). The label table in `docs/setup/mobile-release.md` section 7 and the privacy manifest describe what the phase 1 build collects, with no contacts permission string (T-1698, #1197). The app has an icon, an Android adaptive icon and a splash screen from three files in `apps/mobile/assets/` (T-1691, #1191; clean art T-1701, #1198). No native build was made from them | card STATUS lines, `apps/mobile/assets/README.md` |
| **Release halt (T-1699)** | RUN-15 says what to do about a serious problem in a build members already have: halt the staged rollout in both stores, switch the surface off by flag with incident copy, ship a fixed build in the review-first order (#1196). Its store console control names are not checked against the live consoles | `docs/runbooks/RUN-15-mobile-release-halt.md` |
| Money design | ADR-019: bank first, per-diem under an institution, fees as platform charges. Per-diem cards since 2026-12-02: T-1159 to T-1163 and T-1165 merged (#461, #462, #467, #569, #577, #471); T-1164 waiting, as its card says. Projection and notices: T-1438 to T-1448, T-1613, T-1631 and T-1632 (#1130) merged. Dark behind `ledger.projection`, `ledger.projection.cardAuthorizations`, `notify.projectionNotices` and `wallet.perDiem`, all default false | ADR-019, card STATUS lines, `config/flags.json` |
| Real vendor contact | Dated probes against Crowded's sandbox on 2026-12-06 and 2026-12-07 (`docs/vendors/crowded/README.md`); everything else ran on simulators and fakes | README, commit log |
| Repository split, 2026-12-14 to 16 | The split is cut as T-1584 to T-1614 (map: `docs/setup/repo-split.md`, T-1584, #1060); T-1657 merged (#1109) | commit log |

So the path for the store now runs through T-0060 (staging acceptance, H), T-1259 (real-device checks), T-1264 (store
screenshots from staging) and the person steps in W0 and W3, not through new app code.

## 4. Decisions needed first (owner; nothing below can start without D1 and D2)

| # | Decision | Recommendation | Blocks |
|---|---|---|---|
| **D1** | **DECIDED 2026-12-03.** The product is **Zuz**. The launch domain is **zuzime.com**. The identifiers cannot change after publish and are set in `docs/setup/mobile-release.md` section 1: iOS bundle id and Android package `com.zuzime.app`, URL scheme `zuz`, API at `api.zuzime.com`, legal pages and the `.well-known` files on `zuzime.com` | `com.zuzime.app` (reverse of the domain), as set in `apps/mobile/app.json` | T-0058, store accounts, listing, privacy policy URL |
| **D2** | **DECIDED 2026-12-03.** The publishing entity is **ZuZ LLC**. Still to confirm with counsel: that the LLC, not the foundation, should be the app publisher and the party Crowded and i3 contract with, given the foundation holds the donations. **Verify:** Apple expects financial apps to be submitted by the entity providing the service | One organization account on each store under ZuZ LLC | Store enrolment, the longest lead time on Track A |
| **D3** | **DECIDED 2026-12-07 (O1, option b): phase 1 includes send/receive AND the per-diem wallet and card, following Crowded's structure; it depends on Crowded's answers and money flags stay off until each is approved.** What ships (section 2) and whether the first release is closed (invite only) | Closed cohort, money flags off, manual release after approval | Review notes, the listing |
| **D4** | How a reviewer sees the money features. Options: a review account on staging pointed at sandbox or simulator, or a per-account flag override in production. Flags are global (`config/flags.json`) | The `review` build against staging with the simulators on, plus plain review notes that promise no per-account override. The path and the sign-in are in `docs/setup/mobile-release.md` section 8 | The submission |
| **D5** | Who has the Apple and Google accounts and the AWS and GitHub admin roles on the launch day | Named people, two for each | Everything in W1 and W3 |
| D6 | Soft-launch date. The call said "by December 31" and "January 1" and marked it unresolved | Treat 2026-12-31 as the target for "approved and released to a closed cohort", not for money flowing (section 7) | Planning only |

## 5. Workstreams, in order

Legend: **P** = agent pipeline (card, test first, review, merge). **H** = a person; the agent cannot do it.

### W0. Decide and enrol (this week; long lead times run in the background)

| # | Item | Who | Done when |
|---|---|---|---|
| 0.1 | Answer D5 (D1 and D2 are decided; the identifiers are in `docs/setup/mobile-release.md` section 1) | H | Recorded in a short ADR or in `phase-1-decisions.md` |
| 0.2 | Apple Developer Program, organization enrolment (needs ZuZ LLC's legal name, a D-U-N-S number that matches it, a website on zuzime.com and a zuzime.com e-mail; **verify** lead time, often a week or more) | H | Team id exists, App Store Connect access for two people |
| 0.3 | Google Play Console, organization account (identity verification; **verify** the testing requirements for new accounts) | H | Console access for two people; developer identity verified |
| 0.4 | Domain bought and pointed at the web bucket; real root e-mails for the staging and prod AWS accounts (T-0057 refuses `.example`) | H | `docs/setup/domain.md` steps done |
| 0.5 | GitHub environments `staging` and `prod` with required reviewers; AWS: `bootstrap`, `envs/shared`, three repository variables | H | `docs/setup/release.md` |

### W1. A real staging (P and H)

| # | Item | Who | Done when | Status 2026-12-16 |
|---|---|---|---|---|
| 1.1 | **T-0070** per-environment CI roles so prod is reachable only from the prod job | P | The card's check: a `pull_request` run cannot assume a prod role | Merged, T-0070 (#479) |
| 1.2 | Generate and load secrets with the T-0056 tool (`docs/setup/secrets.md`); WorkOS stays out | H | Secrets exist, none printed | H; no record in the repository |
| 1.3 | **T-0060** staging acceptance: deploy from nothing, smoke suite green, one sign-in, one add-money, one P2P send against the simulators from a development build, a webhook delivered, a worker kill and recovery, an alarm fired on purpose, a restore drill | H with P writing the record | `docs/ops/staging-acceptance.md` filled with commands and results | Open: the ordered record exists (T-1687) and every result reads NOT RUN |
| 1.4 | Staging serves the API the device build will use (a stable HTTPS URL) | H | Smoke green, URL recorded | H; staging deploys run (section 3); the recorded smoke-green run is part of 1.3 |

### W2. The mobile build (P; the critical path)

| # | Item | Who | Done when | Status 2026-12-16 |
|---|---|---|---|---|
| 2.1 | **T-0058** reverse-DNS ids from D1, associated domains (`webcredentials:`, `applinks:`) matching the files T-0048 serves, `assetlinks` fingerprint input, `eas.json` profiles (development, preview, production), per-environment config, `mobile-build.yml`, `docs/setup/mobile-release.md` | P, after D1 | Card tests pass; `eas build` produces a signed artifact for each platform (H runs it once with the store credentials) | Card merged, T-0058 (#480); the first signed build is H and not recorded |
| 2.2 | **T-0059** native passkeys with the RP domain, secure token store, device facts, push registration and removal on sign-out, deep links. **Highest technical risk on the page:** passkeys need a development build, a real device and the associated-domain files live on the domain | P, after 2.1 | Card tests pass; sign-in with a passkey works on one real iPhone and one real Android phone (H) | Sliced into T-1250 to T-1259; T-1250 to T-1258 merged (section 3); T-1259, the real-device run, is open |
| 2.3 | A device pass of the phase 1 screens (sign-in, consent, profile, intent screen, invites, request link, settings, close account), including Dynamic Type and Hebrew RTL | H | A short list of defects, fixed by P | Open (H) |
| 2.4 | TestFlight internal build and Play internal testing build installed by the team | H | Both installed, signed in, no crash on the first run | Open (H) |

### W3. Store readiness (H with P drafting)

| # | Item | Who | Notes | Status 2026-12-16 |
|---|---|---|---|---|
| 3.1 | Privacy policy and terms live on the domain (T-0048 pages) with the real entity and contact | H, P drafts | Counsel reads them. The URL goes in both listings | Pages merged, T-0048 (becf522f); counsel's reading and the live entity details are H, open |
| 3.2 | **Account deletion in the app.** The close-account flow exists (T-0526, `app/settings/close.tsx`); confirm it also deletes or anonymises the account and say so in the listing. **Verify** the store rule on in-app deletion | P checks, H confirms | A reviewer can find it in two taps | Entry point T-1260 (#614) and erasure T-1261 (#626) merged, behind `phase1.accountErasure` (default false); the site's `/delete-account` page, which the listing links, is built (T-1697); the first submission's preconditions are T-1656 (NEEDS OWNER, PRV-203) |
| 3.3 | Apple privacy "nutrition label" and Google Data safety form, filled from what the app actually collects (identity, phone, device id, push token, financial info, contacts if used) | H, P drafts a table | One source table in `docs/setup/mobile-release.md` | Source table merged (`docs/setup/mobile-release.md` section 7) and made to match the phase 1 build, with the privacy manifest and no contacts permission string (T-1698); filling both forms is H, open |
| 3.4 | Sign in with Apple parity if any social login is on (ADR-004: built, `auth.social.enabled` off). Keep it off in phase 1 and passkey-first | P | Fewer review questions | `auth.social.enabled` is false in `config/flags.json`; no card changes it |
| 3.5 | Export compliance (encryption declaration), age rating, content rights, category (Finance) | H | Answers recorded | Open (H) |
| 3.6 | **Financial-services declarations.** Google asks financial apps to declare features and licensing; Apple has rules for money-transfer apps. **Verify** both. The answer depends on D2 and on counsel (T-0759, T-1106) | H with counsel | A written position per store before submission | Open (H with counsel) |
| 3.7 | Listing: name, subtitle, description, keywords, support URL, screenshots at the required sizes. The recorder (`tools/screenshots`) takes real views; Hebrew and English | P produces, H approves | Screenshots from staging, no simulator-only labels | Listing text T-1262 (#629) and the size-mode recorder T-1263 (#624) merged; the app icon, adaptive icon and splash are in the build (T-1691, T-1701); T-1264 (screenshots from staging) is waiting on staging and a person |
| 3.8 | **Review notes and a review account.** Plain explanation of the product, how to sign in (a passkey cannot be entered by a reviewer, so give a review path), what is on and what is off, and the contact for questions (D4) | P drafts, H owns | Reviewer can reach every phase 1 screen without us | Review notes T-1265 (#630) merged; the review-account sign-in path T-1175 is done through T-1210 to T-1214 (#570, #575, #563, #580, #590); the blanks and the recording stay H |
| 3.9 | Remove anything a reviewer could call a dead end: a button for a switched-off feature, "coming soon" copy, placeholder names. **Verify** the rule on hidden or dormant features and on minimum functionality | P | The capability gate (T-1113) already hides off features; recheck every screen | T-1266 (#615), T-1267 (#619) and T-1268 (#621) merged, with the sweep record `docs/ops/dead-end-sweep.md`; the store review log template is T-1269 (#613) |
| 3.10 | eSIM, insurance and any in-app purchase of digital goods: keep off. If they return, **verify** the in-app purchase rules first | owner | Not in phase 1 | Unchanged: not in phase 1 |

### W4. Submit and iterate

| # | Item | Who | Done when |
|---|---|---|---|
| 4.1 | TestFlight external group and Play closed testing with the cohort | H | The cohort installs and signs in |
| 4.2 | Submit to App Review and Play review with **manual release** chosen | H | Both in review |
| 4.3 | Answer rejections the same day. Each rejection becomes a one-line entry in a `docs/ops/store-review-log.md` and a fix | P and H | Approved on both, release held |
| 4.4 | Release to the closed cohort; a serious problem in a released build follows RUN-15 (T-1699) | H | Cohort members are signed in |

### W5. The money gates (Track B; owners other than P)

A flag flips only when its row is fully ticked. Source: `docs/ops/phase-1-gap-analysis.md` launch checklist, ADR-019,
`docs/vendors/crowded/README.md`.

| Gate | Needs | Owner | Status |
|---|---|---|---|
| Crowded production account and IT contact | Production keys, base URL, a named IT contact (the call named Kyle and Daniel). The sandbox is reachable with our key since 2026-12-06 (README probe block). | Ezra, Zvi | Open (sandbox done) |
| Crowded answers in writing (README Q49 to Q76, ADR-019 section 7) | Per-diem endpoints, fund holding, returns and reserve, white-label terms, platform-charges, receipt API | Ezra | Open; per-diem accounts, digital cards and book transfers observed in the sandbox on 2026-12-06 and 2026-12-07 (README probe sections) |
| i3 bank approval of the structure | Crowded sends the checklist once compliance confirms | Crowded, Ezra | Open; a launch gate (T-1114) |
| Counsel | Section 25F and what a donor may claim, whether the foundation qualifies, whose money is in a sub-account, fee authorization, closure | Ezra | Open; none of it verified |
| Individuals outside an institution | Compliance answer (ADR-019 consequence (e)) | Crowded | Open; the main Phase 1 gap |
| KYC | A provider or the bank's own (T-1112). In production the KYC surface opens only through a non-simulated adapter (T-1695) | Owner | Open |
| Israeli rails | ILS wallets and payouts | Crowded | No date; do not promise shekels in phase 1 |
| Wallet confirmation | `wallet.enabled` confirmed for the first partner | Owner | Open |
| Engineering to turn on | T-1159 to T-1165 per-diem, T-0737 platform charges, T-1107 and T-1108 receipts, the Crowded adapter against the real sandbox, T-1114 checklist | P | Per-diem: T-1159 to T-1163 and T-1165 merged, T-1164 waiting; the projection, notices and reconciliation cards are merged and dark (section 3); Crowded per-diem and card adapters bound by config, T-1192 (#568); sandbox contract suites run weekly, T-1384 (#755); T-0737, T-1107, T-1108 and T-1114 are RESCOPED (STATUS lines of 2026-12-02); platform charges T-1145 and the rest wait on the rows above |

### What remains on 2026-12-16

Facts with card ids and flag names only. A person's step is **H**; nothing here is a decision.

- **Track A.** T-0060 (staging acceptance recorded), T-1259 (real-device checks, a desktop handoff), T-1264 (store
  screenshots from staging), the store accounts and forms (W0 0.2 and 0.3; W3 3.3, 3.5 and 3.6; all H), and the
  preconditions of the first store submission in T-1656. Person steps (H) that section 5 marks open: 1.2 (secrets),
  2.3 (device pass), 2.4 (TestFlight and Play internal builds), 3.1 (counsel's reading of the policy pages and the
  live entity details) and 3.8 (the blanks and the recording that `docs/setup/store-review-notes.md`, T-1265, leaves
  to a person). The money flags `wallet.enabled`, `p2p.enabled` and
  `wallet.perDiem` default false in `config/flags.json`.
- **Track B.** The W5 rows above. Each gate that waits on someone outside the pipeline reads Open. The cards that
  wait on them are T-1164 and T-1145.

## 6. Calendar (target; D0 = 2026-12-02; past windows read on 2026-12-16)

"Done" lists merged cards by id (evidence is in section 3 and the card STATUS lines). "Still planned" is the original
wording and carries no new date.

| Window | Track A | Track B |
|---|---|---|
| **Dec 2 to 5** | Done: T-0058 merged (#480) and T-0070 merged (#479), both 2026-12-03. W0 (enrolment, domain, GitHub and AWS setup) is H and not recorded here | Done: ADR-019 (#452) and the team call recorded in `docs/vendors/crowded/README.md` (#464, #468); per-diem ports and adapters T-1159, T-1160, T-1161 and T-1165 merged 2026-12-02 (#461, #462, #467, #471) |
| **Dec 6 to 12** | Done: the review-account sign-in path T-1210 to T-1214 (2026-12-07); T-0059 sliced and T-1250 to T-1252, T-1254 to T-1258 merged (2026-12-08); the store-readiness cards T-1260 to T-1263 and T-1265 to T-1269 merged (2026-12-08). Staging up (1.2 to 1.4): H, not recorded | Done: sandbox probes 2026-12-06 and 2026-12-07 (README); T-1162, T-1163 and T-1192 merged 2026-12-07; the projection cards T-1439 (#885), T-1441 (#883), T-1444 (#886), T-1445 (#874) and T-1446 (#887) merged 2026-12-11. Counsel: H, not recorded here |
| **Dec 13 to 19** | Done so far: T-0059's build cards T-1250 to T-1258 are all merged (T-1253 on 2026-12-13, #934); the staging deploy cards T-1561, T-1563, T-1564 and T-1499 merged 2026-12-15 (#1020, #1021, #1022, #1029). Still planned: T-1259 (real-device passkey checks; the card is open); first signed builds on two real phones (2.4, H); T-0060 recorded (open) | Done so far: T-1438, T-1440, T-1442 and T-1443 (2026-12-14), T-1447 (#1079), T-1448, T-1613 and T-1631 (2026-12-16) and T-1632 (2026-12-17, #1130) merged. Still planned: Crowded sandbox run against our adapter begins |
| **Dec 20 to 24** | Device pass (2.3); listing, labels, review notes (W3; the listing text T-1262, the review notes T-1265 and the label source table are merged); TestFlight external, Play closed testing | i3 checklist received |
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
1. The `review` build is approved by Apple and by Google first; the `production` build is then submitted and approved by both on
   its own review; release is under our control.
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
