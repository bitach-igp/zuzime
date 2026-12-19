# RUN-15 Mobile release halt
Owner: on-call engineer (flags and the fixed build); the people who hold store console access (halt, remove from sale, submit, release) · Severity: SEV1 when a member's money is wrong or personal data is exposed (then RUN-03 or RUN-07 run alongside); SEV2 when a surface is broken and nothing else is · Last tested: never
Alert: none pages. A person declares it in `#incidents` when a serious problem is found in a build members have: a member report that reaches support, a store console crash or message, or an API error rise that started with a release.
Related: REQ-ADM-002; T-0911 (incident copy), T-0058 (release); `docs/setup/mobile-release.md`, `docs/ops/phase-1-decisions.md` row H1; flags named in step 4; RUN-01, RUN-03, RUN-04, RUN-07; `docs/setup/deploy.md` ("Roll back") when the fault is in the server and not the binary

Store console control names below are written from the stores' published help and were not checked against the current consoles (the setup doc marks such items **verify**). The first dry run confirms each name and this file is corrected then.

What can and cannot be done to an installed build:
- Over-the-air updates are not installed (`expo-updates` is absent; `docs/setup/mobile-release.md` section 3), so nothing reaches a build already on a phone except a store update. An installed build cannot be called back.
- Three levers exist: stop more members getting the build (the two store consoles), switch off on the server the surfaces the build reaches (flags), and ship a fixed build (resolution path).
- Flags act on every installed build alike: nothing in the API answers by app version.
- A fault in a screen no flag gates (launch, sign-in, a crash on start) has no flag. Step 3 and the resolution path are then the only levers.
- Members run the `production` build. A version waiting for manual release (rollout plan 4.2) is simply not released: leave it held and go to the resolution path.

## First five minutes
1. Name it in `#incidents`: this RUN, the platform (iOS, Android, both), the app version and build number, what members see, who drives, who holds each console. Tell the bank contact for a SEV1 or SEV2 that touches funds or cards. Do not paste a token, a member's details or a screenshot with personal data.
2. Is it the build or the server? A fault that started with a server deploy and shows in every app version is the server: roll back per `docs/setup/deploy.md` ("Roll back") and RUN-01, and stop here. Otherwise carry on; steps 3 and 4 run at the same time, by different people.
3. Stop more members getting the build (reversible; installed copies keep running).
   - 3a. Google Play, the Play Console: the app, Production (or the testing track the build is on), the release that is being rolled out in stages: halt the rollout ("Halt rollout"). Only a rollout under 100% can be halted; at 100% rely on step 4 and the resolution path. Do not unpublish the app unless RUN-07 says to.
   - 3b. Apple, App Store Connect: if the version uses phased release for automatic updates, pause it on the version ("Pause" under Phased Release; members who update by hand can still get the version). When the build must not be installed at all (a member's money or data is at risk), remove the app from sale (Pricing and Availability, "Remove from Sale"); a pause alone is enough for a defect that only spoils a screen. For a TestFlight build, expire it.
   - A testing track on Play: use the track's own pause or replace its release; confirm the control name in the console.
4. Switch off, on the server, the surfaces the build reaches. A flag flip is two admins and a step-up each (REQ-ADM-002): one admin proposes through `proposeFlagFlip` (`POST /admin/flags/{key}/flips`, body `to: false`, a `reason`, and an `incident` with a `title` of 1 to 80 and a `body` of 1 to 280 characters, plain text, header `X-Step-Up`); a second admin, not the proposer, approves through `approveFlagFlip` (`POST /admin/flag-flips/{id}/approve`). The flag turns off on that second approval. The admin console's Providers and flags page (`/providers/<key>`, Kill switch) proposes the same flip but sends no incident copy, so use the API when members need the banner.
   Pick the flags by surface (the `gates` column in `config/flags.json` names each):

   | Surface in the app | Flag | Shows the incident in `GET /status` |
   |---|---|---|
   | Wallet, add money | `wallet.enabled` | yes |
   | Card | `card.virtual` | yes |
   | Send between members | `p2p.enabled` | yes |
   | Currency exchange | `fx.enabled` | yes |
   | Payouts | `payouts.nium` | yes |
   | Send wizard, recipient context | `phase1.sendWizard`, `phase1.recipientContext` | no |
   | Request links | `phase1.requestLink` | no |
   | Recipient invites | `phase1.recipientInvite` | no |
   | Recipient profile | `phase1.recipientProfile` | no |

   - Only the five money capabilities above put incident copy on Home (`apps/api/src/status/handler.ts`, `STATUS_CAPABILITIES`); copy sent with any other flag is stored and not shown.
   - A flag that is already off cannot be flipped to off again (the API answers 409 `IDEMPOTENCY_CONFLICT`), so copy cannot be added to it. Every money flag defaults off: this step applies to a surface that is on.
   - The API then answers `FEATURE_OFF` (404) for the switched-off feature. The app reads the capability state once per sign-in, so a signed-in member sees the tab disappear at the next sign-in; until then the screen shows its own off state.
5. Read it back without a login: `GET /status` (public) shows the capability as `degraded` with the incident title and body; `GET /admin/flags` or the console page shows the flag off. Tell `#incidents` what is now stopped and what is not.

## Resolution path
- Keep the build halted or removed until a fixed one is live. Do not widen the halted rollout again.
- Fix it as a card on `main` (one card, one PR, the usual gates). No laptop builds: store builds come from the `mobile-build` workflow run from `main` (`docs/setup/mobile-release.md` section 6, step 4). Raise `expo.version` in `apps/mobile/app.json`; the `production` profile raises the build number by itself (`apps/mobile/eas.json`, `autoIncrement`).
- Order of the new submission (decision H1): queue the `review` profile for both platforms (environment `mobile-staging`) and submit it to Apple and to Google. When both approve it, queue the `production` profile (environment `mobile-prod`, which needs its required reviewers) and submit that for its own review on each store. The workflow never submits; a person does, from the consoles or `eas submit`. Ask each store for an expedited review of a build that fixes a serious problem (the way is in each console; verify). Log each store message in `docs/ops/store-review-log.md`.
- Release the approved `production` build by hand. Where the console offers it, release to a small share first (Play staged rollout, App Store Connect phased release): that gives step 3 something to halt if the fix is wrong too.
- Flags back on: only when the surface works in the fixed build. The API cannot tell builds apart, so a flag turned on again reaches every copy of the bad build still installed. Keep it off while the bad build is still in use and the member message below has not been sent. Re-enable money flags in the order Tab 1 of the live spec lists (README, "Rules that hold in every runbook"), two admins each.
- Money and data: wrong balances or transfers are corrected with reversing journals and two-person approval (RUN-03), never by editing `ledger.*` rows; exposed data goes to RUN-07; a card problem to RUN-04.
- Post-incident note within 2 business days, linked from the `#incidents` thread. Set `Last tested` here to the date of the dry run or the incident.

## Member message
Banner copy for the flag flip (plain text, no link): title "We paused part of Zuz" (21 characters), body "We are fixing a problem in the latest update. Your money is safe." (65 characters; leave the second sentence out unless it is true). · Channel: banner (the incident copy on Home) for the five money capabilities; email to members who must update, once the fixed build is released: "A Zuz update fixes a problem in the version you have. Please update Zuz from the App Store or Google Play. Until you do, {the feature} stays switched off." No store listing text changes.

## Verify it is over
- The fixed version is released on both stores and its crash and error figures in each console are no worse than the version before the bad one.
- `GET /status` shows every capability as intended (`ok` or `off`) and carries no incident; `GET /me/capabilities` (signed in) shows the features that should be on.
- The flag changes are audited: each flip has a `flag.flip` audit entry and a row under "Recent flag changes" on the console's Providers and flags page.
- One real device per platform on the fixed build signs in and reaches each re-enabled surface.
- The bad version is neither rolling out nor available to new installs: Play shows the rollout halted or replaced, App Store Connect shows the version replaced or paused as intended and the app on sale.
- No new member reports for 24 hours. Post-incident note written.
