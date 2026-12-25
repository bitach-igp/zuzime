# Dead-end sweep, phase 1 screens and copy (T-1268)

Date: 2026-12-08. Method: **read from the source on `origin/main` (after T-1260, T-1266, T-1267); nothing was rendered and no device was used.** The device pass (rollout plan 2.3) and the native Hebrew review stay with the owner.

A dead end is a button, link or line of copy that leads nowhere, names a feature that is off, shows a raw key, or promises something later. "Phase 1's flags" means the section 2 posture of the rollout plan: no-money screens on; money, eSIM, insurance, concierge, Stripe billing and the assistant surface off (`status.capabilities` not `ok`, features false).

Verdicts: `ok` (the screen's own code was read in full), `skimmed` (only its buttons, test ids and navigation targets were pulled out with grep; the screen was not read through, so the row needs a read before it counts as ok), `fixed here` (T-1268), `fixed in T-1260`, `fixed in T-1266`, `fixed in T-1267`, `new card needed`.

## How each file was read

- **Read in full:** `app/club/index.tsx`, `app/club/hub.model.ts` and its test, the `HomeView` body of `app/(tabs)/home.tsx`, the quick-action, gate and `go*` parts of `app/(tabs)/home.model.ts`, and the copy tables in `src/i18n.ts` that the guard test covers. The Home rows (settings rows, funder card, quick actions) are `ok` on that basis; the destination screens are rated separately below.
- **Skimmed (grep for test ids, navigation targets and title keys, not read through):** `app/index.tsx`, `app/(auth)/sign-in.tsx`, `consent.tsx`, `profile.tsx`, `invite.tsx`, `join.tsx`, `kyc.tsx`, `app/intent.tsx`, `app/settings/*.tsx` (profile, referral, legal, appearance, name, currency, close), `app/pay/request-link.tsx`, `app/help/*.tsx`, `app/connect/[id].tsx`, `app/+native-intent.tsx`. For `app/club/esim.tsx` only the status lines around the empty and error states were read; `app/club/esim/*.tsx` were not opened.
- **Taken from the card named in the verdict:** the T-1260, T-1266 and T-1267 rows rest on those cards' own review, not on a re-read here.

## Screens

| Route | File | Buttons and links | What each reaches with phase 1's flags | Verdict |
|---|---|---|---|---|
| `/` | `app/index.tsx` | Redirect only | Sign-in when signed out, otherwise Intent (first time) or Home | skimmed |
| `/sign-in` (also sign-up, verify, recovery, enrol) | `app/(auth)/sign-in.tsx` | Passkey, phone and send code, "can't use passkey", resend, submit, switch to sign-up, referral code field | Each stays inside the sign-in flow or ends at Consent / Intent / Home; referral code is attribution only | skimmed |
| `/consent` | `app/(auth)/consent.tsx` | Per-document expand and accept, open on the web, Continue, Sign out | Continue goes on to the profile or Intent step; web links open the legal pages on zuzime.com | skimmed |
| `/profile` (onboarding) | `app/(auth)/profile.tsx` | Category choices, connection, programme, Save, Continue without | Save and "Continue without" both go on; "unavailable" state shows a notice and Continue, not a blank | skimmed |
| `/intent` | `app/intent.tsx` | One button per choice, Skip | Choices whose capability is off are hidden (T-1113); with none, Home marks it seen and stays on Home before the screen shows, and the screen itself goes Home as a second guard (T-1696) | skimmed |
| `/(tabs)/home` | `app/(tabs)/home.tsx` | Settings button (the member's initial), incident banner (text only), identity banner, frozen-card banner, assistant proposals banner, purses, Add, Send, Request and Convert, per-diem rows, recent activity (Pay out and the family and membership rows are on Settings, T-2056) | Hero, identity banner and actions show only for capabilities that are `ok` (the hero also while a purse holds money); the add-money prompt and the recent-activity block need the wallet `ok` (rows already loaded still show); banners show only when their condition holds (T-1696); with nothing of these, the profile and qualification rows (T-1946) | ok |
| Home header: Settings | `home-open-settings` to `/settings` | Button, there while Home loads and when it cannot | Settings page (T-1945) | ok |
| Settings: Receive in | `home-receive-in` to `/settings/currency` | Row | Currency screen | ok |
| Settings: Funding links | `home-funding-links` to `/settings/funding-links` | Row, shown only when `wallet.funderLink` is on | Funding links screen | ok |
| Settings: Appearance | `home-appearance` to `/settings/appearance` | Row | Appearance screen | ok |
| Settings: Sign-in methods | `home-sign-in-methods` to `/settings/sign-in-methods` | Row, shown only when the sign-in methods read answers (T-1920) | Sign-in methods screen | ok |
| Settings: Your name | `home-your-name` to `/settings/name` | Button at the top | Name screen | ok |
| Settings, and Home with nothing else: Profile | `home-profile` to `/settings/profile` | Row, shown only when the profile read answers | Profile settings | ok |
| Settings: Referral | `home-referral` to `/settings/referral` | Row, shown only when `referral.mine` answers | Referral screen | ok |
| Settings: Legal | `home-legal` to `/settings/legal` | Row | Legal screen | ok |
| Settings: Close account | `home-close` to `/settings/close` | Button at the end (T-1260) | Close account screen | fixed in T-1260 |
| Settings: Family and membership | `home-family`, `home-funder-entry` to `/funder/family` and `/funder/plans` | Rows, shown only when `billing.stripe` is on | Hidden in phase 1 | ok |
| Settings: Pay out | `home-quick-payout` to `/payout/new` | Row, shown only when `status.capabilities.payouts` is `ok` | Hidden in phase 1 | ok |
| Tab bar | `app/_layout.tsx`, `src/navigation.ts` | Home, Help always; Card, Pay, Club only when something behind them is on | A deep link to a hidden tab goes Home | fixed in T-1266 |
| `/club` | `app/club/index.tsx` | One tile per add-on, entitlement rows | Before: every add-on showed, off ones with a "Coming soon" badge and still opened; entitlement rows printed the raw key. Now: only add-ons whose flag is on appear, entitlement rows use copy per known key (unknown keys are dropped), `open` of an off kind does nothing, and with nothing to show the screen shows an empty state. The tab itself is hidden in phase 1 (T-1266) | fixed here |
| `/club/esim` | `app/club/esim.tsx` | Plans, retry | Reached only with `esim.airalo` on. Its empty-state copy no longer says "come back soon" | fixed here |
| `/club/esim/install`, `/club/esim/usage` | `app/club/esim/*.tsx` | Install, usage | Reached only from an eSIM order; the "Your plan ends soon" title no longer says "soon" | fixed here |
| `/settings/profile` | `app/settings/profile.tsx` | Same form as onboarding, Save | Saves and returns | skimmed |
| `/settings/referral` | `app/settings/referral.tsx` | Make code, Share, Rotate (confirm yes / no), counts | Make creates the code; Share opens the system share sheet; "unavailable" shows a notice | skimmed |
| `/settings/legal` | `app/settings/legal.tsx` | Per-document expand, open on the web, accept again | Each document row opens its body or its web page; a pending item shows its own row | skimmed |
| `/settings/appearance` | `app/settings/appearance.tsx` | Light, dark, system | Applies and shows a notice | skimmed |
| `/settings/name` | `app/settings/name.tsx` | First and last name, Save | Saves, shows a notice | skimmed |
| `/settings/sign-in-methods` | `app/settings/sign-in-methods.tsx` | Add and Remove for Apple and Google, confirm yes / no, Try again | Add opens the phone's browser and comes back here; Remove asks first; with the feature off and nothing linked a line says so, with no button (T-1920) | ok |
| `/settings/currency` | `app/settings/currency.tsx` | Receive-in currency options | Saves, shows a notice | skimmed |
| `/settings/close` | `app/settings/close.tsx` | Check, refund, confirm, step-up | Blocked state names what is blocking; closed state ends the session (T-1260) | fixed in T-1260 |
| `/pay/request-link` | `app/pay/request-link.tsx` | Amount, currency, note, Create, Again, Cancel link | Reached from the intent choice and the Pay tab when request links are on; "unavailable" shows a notice | skimmed |
| `/kyc` | `app/(auth)/kyc.tsx` | Verification steps (the Home identity banner's target) | Not walked beyond its file name; reached from Home `home-kyc` | skimmed |
| `/convert` (read in full 2026-12-23) | `app/convert/index.tsx` | Header back, Swap, amount, Get a quote, Convert now, Done, Convert again, list retry, balance retry | Before: with `fx.enabled` off the form stayed live and said so only after a tap; balances that could not be read showed a zero figure with no way to read them again; a refusal for the recovery hold said "try again". Now the off line replaces the form and the quote buttons (an unanswered conversion keeps the form, so it can still be checked; the list of conversions stays), the balances have a retry, and the hold has its own words (Hebrew unreviewed). A rate that ran out, or a quote refused for want of a rate, leaves Get a quote there. The "contact support" lines carry no link: Back goes Home, where the Help tab is. Done and Back go Home | fixed in T-1279 |
| `/connect/[id]` (read in full 2026-12-24) | `app/connect/[id].tsx` | Assistant (MCP) connection consent | With `mcp.enabled` off, a not-available line; see "Assistant screens" below | fixed in T-1276 |
| native intent | `app/+native-intent.tsx` | No UI: maps incoming links through the allowlist (T-1256) | Not walked; no screen | skimmed |
| `/invite` and `/join` | `app/(auth)/invite.tsx`, `join.tsx` | Accept, sign in | Invite goes to sign-in or accepts; Join shows `screen-join-off` when funding is off, with no action | skimmed |
| `/help` | `app/help/index.tsx` | Call, WhatsApp, e-mail, FAQ, Emergency | Only the contacts that exist; no chat row; no Emergency without a number | fixed in T-1267 |
| `/help/emergency` | `app/help/emergency.tsx` | Call | Reached only when an emergency number is set; "unavailable" otherwise | fixed in T-1267 |

## Copy

`apps/mobile/src/i18n.dead-ends.test.ts` fails the build on "coming soon", "soon", "בקרוב", "TODO", "TBD", lorem, "placeholder", "example." and "Kesher" in either locale. It found five values; all are reworded here: `hub.addon.off` (removed, with the unused `hub.addon.waitlist` and `hub.empty`), `esim.empty.body`, `usage.expiring.title`, `kyc.pending.body`, and `hub.subtitle` (no "plan" while membership billing is waived, ADR-019). The new Hebrew is unreviewed.

## Funder screens (T-1273)

Date: 2026-12-10. Owner answer (a), `docs/ops/phase-1-decisions.md` E1: "membership" stays the product word; only `funder.off` and `family.off` were reworded (English and Hebrew; the Hebrew is unreviewed). `funder.off` says membership billing is waived and nothing is charged. `family.off` is the neutral "The family view is not available.", because the family and member screens go off on `FEATURE_OFF` from `/households/*`, which comes from `wallet.enabled`, not from billing. Every file in `apps/mobile/app/funder/*.tsx` was read in full, and each navigation target was checked against `app/`. Nothing was rendered.

| Route | File | Buttons and links | What each reaches | Verdict |
|---|---|---|---|---|
| `/funder/plans` | `app/funder/plans.tsx` | Market, choose plan, save card, Continue, Retry | Before: plans and prices loaded with no flag gate, and Save card and Continue showed while `billing.stripe` was off; the off state came only after a tap. Now the model reads the member's capabilities first and shows the off line (`funder.off`) with no plans, card or Continue when `billing.stripe` is not true (a failed read changes nothing). Continue goes to `/kyc` when unverified, otherwise `/funder/invite` | fixed in T-1273 |
| `/funder/invite` | `app/funder/invite.tsx` | Kind, Send, Send again, Cancel | Before: Send showed `funder.off` as an error banner under a live form. Now the model shows the off line instead of the form when `billing.stripe` is not true or the list answers `FEATURE_OFF`; a refusal on Send itself still shows the banner | fixed in T-1273 |
| `/funder/family` | `app/funder/family.tsx` | Show in other currency, Memberships and billing, Add money, Open, Send again, Invite | `/fund/add-money`, `/funder/member`, `/funder/billing`, `/funder/plans` all exist. The off state (from `wallet.enabled`) now reads "The family view is not available." | fixed in T-1273 |
| `/funder/member` | `app/funder/member.tsx` | Show in other currency, card rows, Retry | Card rows go to `/funder/controls`. The off state (from `wallet.enabled`) reuses `family.off`, now neutral | fixed in T-1273 |
| `/funder/controls` | `app/funder/controls.tsx` | Toggles, Hand back, Freeze, Unfreeze | Stays on the screen; the error state shows a banner | ok |
| `/funder/billing` | `app/funder/billing.tsx` | Cancel, confirm, keep, Retry | Stays on the screen; empty and error states have copy; the off state now says billing is waived and nothing is charged | fixed in T-1273 |
| `/funder/link-invite` | `app/funder/link-invite.tsx` | Kind, Send, Verify, Cancel | Verify goes to `/kyc`, which exists | ok |

Every route the funder screens push exists and no raw key is printed. The off states of `/funder/plans` and `/funder/invite` are now known up front from the existing capabilities read (no new API); the family, member and billing screens learn it from their first call, which already answers with the off state instead of content.

## The last three "not available yet" keys (T-1394)

Date: 2026-12-10. The three keys T-1273 allowlisted are reworded to what is true (English and Hebrew; the Hebrew is unreviewed, owner or native review), the allowlist in `apps/mobile/src/i18n.dead-ends.test.ts` is deleted, and the "not available yet" test now runs over every key in both locales. Read from the source; nothing was rendered.

| Key | Route | File | Cause traced | What the screen showed before | Verdict |
|---|---|---|---|---|---|
| `pay.link.unavailable` | `/pay/request-link` | `app/pay/request-link.tsx` | The API answers `FEATURE_OFF` on all request-link routes unless `p2p.enabled` and `phase1.requestLink` are on; or the build has no web base URL. `phase1.requestLink` is not client-visible, so the first list read is the only signal | The amount, note and currency rows and the Share footer rendered and were tappable until the list read answered `FEATURE_OFF`. Now the screen shows the title and a skeleton until that read has answered (`loaded`), then the off line or the form. The no-base-URL banner is `info`, not `danger`. After a first failure other than `FEATURE_OFF` the live form still shows with the generic error (unchanged behaviour) | fixed in T-1394 |
| `join.off` | `/join?token=` | `app/(auth)/join.tsx` | `billing.stripe` off (membership billing waived, ADR-019). `GET /funder-invites/{token}` (preview) is not guarded, so a valid token previewed as `open` and only Accept answered `FEATURE_OFF` | The funder, plan, price and Accept footer, then the off line after a tap. Now the model reads the member's capabilities first: `billing.stripe` not true (false or missing) shows the off line and never previews; a failed read changes nothing; `FEATURE_OFF` on preview or accept stays the fallback | fixed in T-1394 |
| `referral.unavailable` | `/settings/referral` | `app/settings/referral.tsx` | `growth.referral` off for the party; `GET /me/referral` answers `FEATURE_OFF` | The screen starts as a skeleton with no control and turns to the off line on the first call, so no action was ever shown | copy only, fixed in T-1394 |

The allowlist is empty. The English problem `detail` strings in `apps/api` that still say "not available yet" are not shown by the app and are out of scope. Gating the invite preview on `billing.stripe` server-side is a billing API change and would need its own card.

## Card screens (T-1277)

Date: 2026-12-24. Every file in `apps/mobile/app/card/*.tsx` and `card.model.ts` was read in full. Nothing was rendered on a device; the Hebrew is unreviewed. Flags are read from `GET /me/capabilities`; a failed read counts as off. The tests are the `T-1277` block of `app/card/card.model.test.ts`.

| Route | File | Buttons and links | What each reaches | Verdict |
|---|---|---|---|---|
| `/card` | `app/card/index.tsx` | Verify identity, Freeze, Unfreeze, Get a new card, Activate, Order a physical card, Controls, Lost or stolen, Add to wallet, Try again | Add to wallet shows for an active card while `card.pushProvisioning` is on: Apple Wallet on an iPhone, Google Pay on Android, none on the web. The Wallets list shows with a button or a token, and names the wallet. There is no card details row: no part of the app opens the details token. A closed card has no Controls or Lost rows. An unread card list gives the error and Try again. The tracking address shows as text | fixed in T-1277 |
| `/card/controls` | `app/card/controls.tsx` | ATM and online toggles, Back, Try again | A toggle the funder locked is disabled. The assistant purchases row shows only while `card.agentic` is on, in words | fixed in T-1277 |
| `/card/physical` | `app/card/physical.tsx` | Country, Order card, Review documents, Try again, Back | With `card.physical` off it says so, with Back and no form | ok |
| `/card/lost` | `app/card/lost.tsx` | Three reasons, Freeze, Get a new card, Done, Try again, Back | Freeze shows for an active card only. A replacement order is named only while `card.physical` is on and no other physical card is held. After a failed read there is Try again; with no card, the no-card words and Back | fixed in T-1277 |
| `/card/activate` | `app/card/activate.tsx` | Last four digits, Activate, Done, Try again, Back | No field for a closed card, with no card, or while the card list is unread. The copy names no PIN step | fixed in T-1277 |

| What | Where | Verdict |
|---|---|---|
| A card details view (REQ-CRD-002): the row returns with a component that opens the details token | `app/card/index.tsx` | new card needed |
| With `card.pushProvisioning` on, the Zuz card's payload has no OS wallet sheet to take it, and `card.wallet.added` follows the server's answer (T-1679 and T-1680 cover the per-diem card) | `app/card/card.model.ts` | new card needed, before that flag is on |
| The order form offers the US and Israel; a country the issuer does not mail to (REQ-CRD-010) is answered with the general error | `app/card/physical.tsx` | new card needed, before an issuer with fewer countries is used |
| `/card/activate` shows its field only for a physical card that waits for activation. Opened with no card id, or with a virtual card's, it picks the one that waits; with none, it says there is nothing to activate (`card.view.test.tsx`, T-2209) | `app/card/activate.tsx` | fixed in T-2209 |
| The lost screen names a replacement order only when it is offered after the report: a physical card's report leads on to the order, and after a virtual card's it takes a card still open (`card.view.test.tsx`, T-2209) | `app/card/lost.tsx` | fixed in T-2209 |

## Wallet and funding screens (T-1278)

Date: 2026-12-24. Every file in `apps/mobile/app/wallet/*.tsx` and `apps/mobile/app/fund/*.tsx`, with `add-money.model.ts` and `auto-reload.model.ts`, was read in full. Nothing was rendered on a device; the new Hebrew is unreviewed. The tests are the `T-1278` blocks of `wallet.view.test.tsx` and the fund tests.

| Route | File | Buttons and links | What each reaches | Verdict |
|---|---|---|---|---|
| `/wallet` | `app/wallet/index.tsx` | Purse control, search, kind filters, rows, Show more, Try again | A row opens `/wallet/transaction`. A purse whose activity could not be read says so, with no search or filters, and with Try again unless the wallet is off. The kind filters stay whatever the flags say: they sort past rows. The empty list names no kind of activity. A further page that fails leaves Show more there to press again | fixed in T-1278 |
| `/wallet/transaction` | `app/wallet/transaction.tsx` | Contact support, Cancel payment, confirm, keep, Try again, Back | Contact support goes to `/help`. A row that could not be read has Try again and Back; with the wallet off the line says activity is not available, with Back | fixed in T-1278 |
| `/fund/add-money` | `app/fund/add-money.tsx` | Member, currency, purse, method, institution, consent, quote, confirm, Check payment, open the page again, Done, Add more, Top up automatically, Try again | With `wallet.enabled` off it says so, with no control; a payment not yet finished keeps Check payment. A screen that could not be loaded has Try again and no form. With `funding.ach` off there is no bank transfer and no payment page; no instant bank method is offered whatever `funding.rtp` says. Top up goes to `/fund/auto-reload`. The "contact support" lines carry no link: Back leads to Home, where the Help tab is | fixed in T-1278 |
| `/fund/auto-reload` | `app/fund/auto-reload.tsx` | Purse, amounts, method, saved methods, Save and turn on, Turn off, Try again | With `wallet.enabled` off it says so, with no form. A rule that could not be read has Try again and no form. With no saved method listed there is no Save: a rule that is on keeps Turn off, and otherwise the line says there is none | fixed in T-1278 |

| What | Where | Verdict |
|---|---|---|
| A screen or list that saves a payment method: the app lists saved methods only in a development build, so elsewhere auto-reload cannot be turned on | `app/_layout.tsx` (`paymentMethods`) | new card needed, before `wallet.enabled` turns on |
| Home and the family view offer Add money while the wallet is `ok` also when no method can be offered (no payment sheet is bound, and `funding.ach` is off); the screen then says adding money is not available here | `app/(tabs)/home.model.ts`, `app/funder/family.tsx` | new card needed, before `wallet.enabled` turns on |
| Auto-reload offers Apple Pay and Google Pay on every platform, apart from the saved method chosen | `app/fund/auto-reload.tsx` | new card needed, before `wallet.enabled` turns on |

## Assistant screens (T-1276)

Date: 2026-12-24. `app/connect/[id].tsx`, `connect.model.ts`, every file in `app/settings/assistants/*.tsx` and the two models beside them were read in full. Nothing was rendered on a device; the new Hebrew is unreviewed. `mcp.enabled` stays off; the tests run the screens with it off and on. The tests are the `T-1276` blocks of the three `*.model.test.ts` files.

| Route | File | Buttons and links | What each reaches | Verdict |
|---|---|---|---|---|
| `/connect/[id]` | `app/connect/[id].tsx` | Scope rows, Connect, Not now, Try again, header Back | With `mcp.enabled` off, a not-available line and Back. A request that could not be read has Try again. A scope is offered when the app has words for it and its tier's flag reads on (`mcp.write.enabled`, `mcp.money.propose`; flags that cannot be read count as off); anything else asked for is said to be not offered and is never sent; with nothing to offer there is no Connect. Once answered, a line says so and neither button shows. An answer that arrives after the screen was left opens nothing, and a connection made that way is listed under Assistants. A request refused for the assistant itself leaves Not now | fixed in T-1276 |
| `/settings/assistants` | `app/settings/assistants/index.tsx` | Recent activity, Show more, Revoke access, Try again, header Back | Each stays on the screen and works with `mcp.enabled` on or off. A scope with no words is described without its name. The empty list promises no connection | fixed in T-1276 |
| `/settings/assistants/proposal` | `app/settings/assistants/proposal.tsx` | Proposal rows, Approve, Decline, Try again, header Back | Approve is left out while the kind's flag reads off (`p2p.enabled`, `wallet.enabled`, `card.agentic`), and after a refusal for a flag that is off or for the assistant; Decline stays. A list that could not be read has Try again and does not read as empty. An approved load says added, being added, on hold, not added, or waiting on a step this screen cannot do, as the answer says | fixed in T-1276 |

| What | Where | Verdict |
|---|---|---|
| A scope of a product that is off for the member (card, eSIM, wallet, transfers) is not offered, whatever its tier's flag says | `app/connect/connect.model.ts` | new card needed, before `mcp.enabled` turns on |
| An approved load that waits on a payment step can be finished from the app | `app/settings/assistants/proposal.tsx` | new card needed, before `mcp.money.propose` turns on |

## Pay screens (T-1281)

Date: 2026-12-24. `recipient.tsx`, `amount.tsx`, `confirm.tsx`, `request.tsx`, `split.tsx`, `inbox.tsx`, `qr.tsx` and `pay.model.ts` in `apps/mobile/app/pay/` were read in full. Nothing was rendered on a device; the new Hebrew is unreviewed. The tests are the `T-1281` blocks of `pay.model.test.ts` and `confirm.view.test.tsx`. No flag changed.

| Route | File | Buttons and links | What each reaches | Verdict |
|---|---|---|---|---|
| `/pay/recipient` | `app/pay/recipient.tsx` | Continue, Invite, Pick from contacts, Scan a code, Open settings | Continue goes to `/pay/who` while the send wizard is on, otherwise `/pay/amount`. Invite, contacts and scan show only while their flag is on. The help under the field names contacts and scanning only while that button is there | fixed in T-1281 |
| `/pay/amount` | `app/pay/amount.tsx` | Change, purse and account rows, Try again, Continue, Request it instead | Change goes to `/pay/recipient`, Continue to `/pay/confirm`, Request it instead to `/pay/request`. An account that cannot pay says why on its row | ok |
| `/pay/confirm` | `app/pay/confirm.tsx` | Change, Send, Done, Cancel payment, context rows, Back to the questions, Try again, Choose where to pay from, repeat confirm | A held send says until when and offers Cancel. A refused cancel says the payment can no longer be cancelled and leaves Done. Sent and received amounts follow the transfer's state: a cancelled one says cancelled. A conflict on a send points to the activity. The context card and the wizard's summary show only while their flags are on | fixed in T-1281 |
| `/pay/request` | `app/pay/request.tsx` | Change, currency, Send request, Share a request link, Check your requests, Done | Check your requests goes to `/pay/inbox`; the link button shows only while request links answer | ok |
| `/pay/split` | `app/pay/split.tsx` | Total, add and remove members, Send requests, Check your requests, Done | With a total and no one added, or a total too small to share, a line says why the button is off. A member who cannot be asked: the words say to remove them | fixed in T-1281 |
| `/pay/inbox` | `app/pay/inbox.tsx` | Pay, Decline, Cancel request, Ask again, Cancel payment, Try again, repeat confirm | A paid request that is held says until when and offers Cancel. A request found closed on Pay or Decline is read again. An inbox that could not be read has Try again. An expired request the member asked for has Ask again (the request screen, filled in); one they were asked to pay says to ask for a new one | fixed in T-1281 |
| `/pay/qr` | `app/pay/qr.tsx` | Copy code (when the code cannot be drawn), amount, Try again | The code and the amount show only once `p2p.scanCode` reads on. While the flags are read, and with the flag off, the screen says to be paid to the phone number. A flags read that fails says the same and has Try again | fixed in T-1281 |

| What | Where | Verdict |
|---|---|---|
| The My code row of the Pay home shows whatever `p2p.scanCode` says; with it off the row opens the line above | `app/pay/index.tsx` | new card needed, if the row is to be hidden |

## Found, not fixed here

| What | Where | Verdict |
|---|---|---|
| "Paying for a membership is not available yet." is a mild promise (`funder.off`), and `funder.invite.state.accepted`, `family.*`, `billing.*` talk about memberships while billing is waived | `apps/mobile/src/i18n.ts`, funder screens (all behind `billing.stripe`, hidden in phase 1) | fixed in T-1273 |
| "Club" is the tab name and appears in `tabs.club`, `hub.title`, "Club rate", "Club purchase". The guard test does not ban it until the owner decides whether it is a product term to keep beside Zuz or a leftover placeholder | `apps/mobile/src/i18n.ts` | owner question (in the PR) |
| The eSIM screen has an empty state but no retry action there (the error state has one) | `app/club/esim.tsx` (not a T-1268 file; screen is dark in phase 1) | fixed in T-1274 |
| `ADDON_ROUTES.insurance` points at `/club/insurance`, and no such screen exists under `app/club/`. The tile is hidden while `insurance.coverGenius` is off, but it would lead nowhere if the flag turned on (concierge points at `/help`, which exists) | `app/club/hub.model.ts` | new card needed: T-1272 (needs owner) |
| Entitlement keys other than `esim.dataGb` and `concierge.calls` (for example `p2p.monthlyLimitMinor` in plan templates) are dropped from the hub by design: they have no member copy. A new member-visible entitlement needs a copy key in `ENTITLEMENT_COPY` and both locales | `app/club/hub.model.ts` | ok (by design) |
| Not walked: wallet, fund, pay (send, split, inbox, QR) and funder screens. They are off in phase 1 or gated by money flags and belong to the sweep of the card that turns them on | `app/wallet`, `app/fund`, `app/pay`, `app/funder` | new card needed (when each flag is approved): T-1278 wallet and fund, T-1281 pay; funder in T-1273, card in T-1277, convert in T-1279, assistants in T-1276. The Pay tab's home with p2p off, only reachable if the request-link or invite flag order is broken, is T-1280 (defensive) |

## After the redesign (T-1956, 2026-12-24)

Method: `tools/screenshots/look.mjs` over every screen it lists, rendered in a browser against the local stack with every flag on, in light and dark, English and Hebrew, at 390 and 320 points, at text size 1 and 2. No device was used; the phone pass is `handoff/desktop/T-1956-redesign-on-phones.md`.

| What | Verdict |
|---|---|
| A way out on each screen pictured: a tab bar, a back button, or a button in the screen (sign-in, the invite and link screens, the first-time choice) | ok |
| Not shown by the browser run: the passkey enrolment step, the consent and first-time profile screens, identity verification, a payout's detail, eSIM install and usage (the seeded data cannot reach them) | not walked here; each has its own card's view tests |
| The Balance screen's filter chips scroll sideways, which the tool reports as a failed width. It is the intended row | ok |

