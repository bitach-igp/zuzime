# Store review notes for Apple and Google (T-1265)

One source file for what App Review and Play review read. **H owns every word and every blank.** Edit this file first, run
`node --test tools/store-review-notes.test.mjs`, fill the blanks, then paste each block into its console field. Nothing in this
repository contacts Apple or Google. The reasoning behind the approach (the `review` build on staging, the hybrid sign-in, why
there is no review account) is `docs/setup/mobile-release.md` section 8; the store listing text is `apps/mobile/store/listing.json`.

Rules these notes keep, from section 8: they promise nothing section 8 rules out, they claim only features that are on, and
they never say a reviewer's account has anything another account lacks. The one-time code, a phone number and an e-mail address
are never written in this repository: a blank marks each place a person fills, written as "H:" and a short label inside double square brackets.

**Limits (verify both against the current App Store Connect and Play Console help before the first submission):** App Review
notes 4000 characters, Play App access instructions 500 characters. The test holds each block to those numbers.
**Language:** English. Both reviews are read in English (verify for Play).

## Block 1: App Store Connect, "Notes for review"

<!-- block:asc-notes:start -->
```text
This first release is about your account: sign in with a passkey, set your name and get help. Features that move money are not in this release.

About this build
This is the review build. It is connected to our test environment (staging), so all data is sample data and no real money moves. No real bank or identity check is used.

How to sign in (a passkey account, no user name or password)
1. Open the app and choose Create account.
2. Enter any phone number.
3. When asked for the one-time code, enter [[H: staging one-time code]].
4. Accept the system "Create a passkey" prompt. The device needs a screen lock.
Later launches use "Sign in with passkey". If "Can't use passkey?" is chosen, the same code is used. If the passkey cannot be created on your device, a screen recording of this whole flow is here: [[H: screen-recording link]].

Who can hold an account
A bank account is for a person who is 14 or older, and under 18 it needs the consent of a parent or guardian. An institution (a non-profit organization) opens it for the person. The account you create in the steps above is for sign-in and holds no money.

What is on in this build
- Create an account and sign in with a passkey [[H: confirm on in staging]]
- Read the terms and the privacy policy in the app [[H: confirm on in staging]]
- Set your name and choose a light or dark look [[H: confirm on in staging]]
- Help tab with support contacts [[H: confirm on in staging]]
- English and Hebrew [[H: confirm on in staging]]
- Close your account in the app [[H: confirm on in staging]]

What is off, and why you do not see it
These are switched off for every account and the app hides them: no button and no placeholder text appears for them. Adding money, wallet, sending to a person, cards, donation receipts, invitations, request links, referral codes, eSIM, insurance, concierge, subscription billing and the assistant. Every account sees the same features. If you need to see a money feature, please ask us and we will send a demo video recorded on staging.

Account deletion
You can close your account in the app (Home, Settings, Close account).

Support: [[H: support address]]
Contact for questions: [[H: contact name]], [[H: contact phone]], [[H: contact e-mail]]
```
<!-- block:asc-notes:end -->

## Block 2: App Store Connect, "Sign-in required"

Apple's sign-in section has a user name field and a password field. Leave both empty and paste this text where Apple allows an
explanation (the notes field above carries the same steps).

<!-- block:asc-signin:start -->
```text
User name: none. Password: none. Zuz has no user name or password. An account is a phone number and a passkey, and a passkey cannot be handed over, so please create your own account on the staging build. Choose Create account, enter any phone number, enter the one-time code [[H: staging one-time code]], then accept the system "Create a passkey" prompt. The device needs a screen lock. A screen recording of the whole flow: [[H: screen-recording link]]. Contact: [[H: contact name]], [[H: contact phone]], [[H: contact e-mail]].
```
<!-- block:asc-signin:end -->

## Block 3: Play Console, "App access" instructions

<!-- block:play-app-access:start -->
```text
Test build on our staging environment: sample data, no real money. No user name or password; sign in with a passkey. Choose Create account, enter any phone number, enter the one-time code [[H: staging one-time code]], accept "Create a passkey" (screen lock needed). Same features for every account. Institutions open bank accounts: 14+; under 18 with consent. Recording: [[H: screen-recording link]]. Close account: Home, Settings, Close account. Contact: [[H: contact name]], [[H: contact e-mail]]
```
<!-- block:play-app-access:end -->

## What is off and why

Every money flag group in `config/flags.json` has `defaultProd: false`, and the app's capability gate (`GET /me/capabilities`)
hides each one: no button, and no "coming soon" text (T-1113, T-1173). The groups:

- **wallet**: `wallet.enabled` and the other `wallet.*` flags.
- **send**: `p2p.enabled`.
- **card**: `card.virtual`, `card.physical` and the other `card.*` flags.
- **receipts**: the donation receipt has no flag of its own in the registry today, and it is not part of the phase 1 screens, so
  it is named as off. A test fails if a receipts flag is added, so this file gets its row.

Also off, and named in the notes only as "off": invitations, request links and referral codes (`phase1.recipientInvite`,
`phase1.requestLink`, `growth.referral`), eSIM, insurance, concierge, subscription billing and the assistant surface.
`apps/mobile/store/listing.json` claims none of them. Flags are global: there is no per-account setting, so the notes say every
account sees the same features, and a request to see money movement is answered with a demo video from staging (section 8).

## The camera (T-1922)

The scanner is behind `p2p.scanCode`. While the flag is on: Pay, then "Scan to pay", or Send and then "Scan a code". The camera is asked
for only on that press; it reads a Zuz pay code on the phone and takes no photo. A build with the camera permission goes to the stores only
for the release that switches the flag on, so H adds this location to Block 1 in that submission, and the row in the table below
turns to "on" when the flag does.

## Claims against flags

The notes claim only the "on" rows; the "off" rows are listed as off. The test reads `config/flags.json` for each row.

| Claim | Flag | State |
|---|---|---|
| Sign in with a passkey | `auth.passkey.primary` | on |
| English and Hebrew | `ui.hebrew` | on |
| Terms and privacy policy in the app | — | on |
| Set your name, light or dark look | — | on |
| Help tab | — | on |
| Close account (Home, Settings, Close account) | — | on |
| Invitations | `phase1.recipientInvite` | off |
| Request links | `phase1.requestLink` | off |
| Referral codes | `growth.referral` | off |
| Wallet | `wallet.enabled` | off |
| Sending to a person | `p2p.enabled` | off |
| Scanning a pay code | `p2p.scanCode` | off |
| Cards | `card.virtual` | off |
| Erasure of contact data on closing | `phase1.accountErasure` | off |

The last row is why the notes say only "close your account", as `listing.json` does, and make no claim about erasure.

## Blanks a person fills

- [[H: contact name]]
- [[H: contact phone]]
- [[H: contact e-mail]]
- [[H: support address]]
- [[H: staging one-time code]]
- [[H: screen-recording link]]
- [[H: confirm on in staging]]
