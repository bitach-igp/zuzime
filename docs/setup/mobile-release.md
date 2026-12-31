# Mobile release: ids, EAS builds, store accounts and review (T-0058)

Operator runbook for getting a signed Zuz build of `apps/mobile` to TestFlight, Google Play internal testing and, later, review.
Items marked **H** need a person with an account; the agent pipeline cannot do them and must never contact Apple, Google or Expo.
Items marked **verify** are from memory of the stores' published rules and were not checked against the current text.
Nothing here was run: no build has been made, no store was contacted, no device was used.

## 0. Named blockers (read first)

| Blocker | What it stops | Card |
|---|---|---|
| `https://api.zuzime.com` is created by Terraform since T-1174 (an alias of the IL API for phase 1, the member token issuer's name) but the record exists only after the owner's next apply of `envs/prod` | **A `production` build is BLOCKED** until that apply has run and the smoke suite has passed against `https://api.zuzime.com` (it would otherwise point at a host that does not resolve). The owner confirmed `api.zuzime.com`; the mobile config enforces it | T-1174 (built; apply is the owner's) |
| The apex `zuzime.com` serves the site and the `.well-known` files since T-1178, but only after the owner's apply of `envs/staging` and `envs/prod`, a deploy of the web site with the real Apple Team ID in `apps/web/src/app-ids.ts` (a placeholder today; the Android upload-key fingerprint is set, T-1903, and can be published to staging alone, section 2), and no other CloudFront distribution holding the alias | **Blocks T-0059**: passkeys and universal links cannot be verified on a device until then | owner apply + `app-ids.ts` (T-1178 built) |
| The staging apex `staging.zuzime.com` needs the same apply and the same `app-ids.ts` values for the `review` build | The review build's passkeys and links | owner apply (T-1178 built) |
| The reviewer's sign-in needs a real passkey ceremony on staging: the API side is built (staging runs the WebAuthn leg on `staging.zuzime.com`), but the app cannot create a passkey until native passkeys exist, and staging needs its first apply and the real ids (section 8) | **Blocks the store submission** | T-1175 (design), T-1210 to T-1214 (built), T-0059, T-0060, T-0058 ids |
| Before any process binds a non-simulated sign-in code leg, the End User Messaging protect configuration's country rule set and the account's monthly text message spend limit must be set, and the sender registered for every country a member's number is in where that country requires it (setting names: `docs/setup/notify-aws.md`, "Sign-in codes"). The `production` build binds `PROVIDER_AUTH_OTP=eum-sms` with the real passkey leg (the T-1176 guard accepts no simulated `auth` port there); staging keeps `PROVIDER_AUTH_OTP=sim` for the store reviewer (R2). Migrations `identity/0019` and `identity/0020` are applied and verified on a fresh Postgres | Any process that binds `eum-sms`, so any `production` build | T-1176, T-1692 (#1194), T-1700 (#1200) |
| The AASA file and the Android filter must claim the same paths (settled by T-1270: both cover `/r`, `/r/*`, `/invite`, `/join`, `/link` (the funding link, screen `apps/mobile/app/(auth)/link.tsx`), `/connect/*` and `/auth/social` (the return of a browser sign-in, T-2128) only; served after the next web deploy) | Consistency; before T-0059 tests links | T-1270 (supersedes T-1177) |

Plan context: `docs/ops/phase-1-rollout-plan.md` workstreams W2 and W3. Native bindings (passkeys, secure store, push) are T-0059 and
are **not** in a build made from this card; a build from here cannot sign in with a real passkey yet.

## 1. Identifiers (owner decision D1, confirmed 2026-12-03; they cannot change after publish)

| What | Value | Where it is written |
|---|---|---|
| Product and display name | `Zuz` | `apps/mobile/app.json` `expo.name` |
| iOS bundle identifier | `com.zuzime.app` | `expo.ios.bundleIdentifier`; `apps/web/src/app-ids.ts` `iosBundleId` |
| Android package | `com.zuzime.app` | `expo.android.package`; `apps/web/src/app-ids.ts` `androidPackage` |
| Minimum Android version | Android 9 (API 28), which passkeys need | `android.minSdkVersion` of the `expo-build-properties` plugin in `apps/mobile/app.json` (a test checks) |
| URL scheme | `zuz` | `expo.scheme` (the pre-rename scheme is gone; no alias is kept) |
| Launch domain | `zuzime.com` | associated domains below |
| API (production) | `https://api.zuzime.com` | `eas.json` `production`, enforced by `src/config.ts` |
| iOS associated domains | `webcredentials:zuzime.com`, `applinks:zuzime.com` | `expo.ios.associatedDomains` |
| Android app link | `https://zuzime.com` paths `/r`, `/r/*`, `/invite`, `/join`, `/link`, `/connect/*`, `/auth/social`, auto-verified | `expo.android.intentFilters` |

A test (`apps/mobile/src/config.test.ts`) fails if `app.json` and `apps/web/src/app-ids.ts` disagree on the two ids, or if the
associated domains drift from the two above. The Expo `slug` is `zuz` (set by the product rename, #477; no EAS project exists yet, so it is still free to
choose, and it cannot change once `eas init` has run).

## 2. What the web site still needs from a person

`apps/web` renders `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` from `apps/web/src/app-ids.ts`. After
T-1903 three of its four fields are real. `appleTeamId` is a **placeholder on purpose** (an invented value would break passkeys and
universal links silently) and a staging or production site build refuses it until it is set. `androidCertSha256` holds the upload key
certificate of the EAS default keystore; when Google issues the Play App Signing key, its certificate must be added as a second entry
(apps installed from Play are signed with that key, so without it their passkeys and links fail):

| Field | Input | Where a person gets it |
|---|---|---|
| `appleTeamId` | The 10-character Apple Team ID (upper-case letters and digits) | developer.apple.com, Membership details (**H**, after enrolment) |
| `androidCertSha256` | SHA-256 fingerprint(s) of the signing certificate, 32 colon-separated hex bytes each | Play Console, the app, Setup, App signing: "App signing key certificate" SHA-256 (the key Google signs releases with). Add the "Upload key certificate" too while testing from an uploaded build. `eas credentials` shows the upload key's fingerprint (**H**) |

`androidPackage` and the upload key's entry of `androidCertSha256` are already set. What is left in `apps/web/src/app-ids.ts` is
`appleTeamId` (replace the whole placeholder) and, once Google issues it, the Play App Signing certificate as a second entry of
`androidCertSha256`. After either change run `node --test tools/release/*.test.mjs` and the web tests (`pnpm --filter @zuz/web test`;
the tests that pin today's values must then be updated honestly), and publish with `deploy-web`. `mobile-build.yml` refuses a
`production` build while `app-ids.ts` still contains `PLACEHOLDER`.

### Publishing only the Android file to staging (T-1903)

The staging site cannot be built yet (the Apple Team ID is a placeholder, and the legal pages come from the
API). `assetlinks.json` can go out alone. A person with the right to dispatch runs, after the change is on `main`:

```
gh workflow run deploy-web.yml --ref main -f environment=staging -f associations_only=true
```

Before the first run the owner adds four **secrets** (not variables) on the `staging` environment: repository Settings, Environments,
`staging`, Environment secrets, or from a terminal, where each command asks for the value so it is not typed on the command line:

```
gh secret set AWS_CI_ROLE_ARN --env staging --repo bitach-igp/zuzime
gh secret set AWS_STAGING_ACCOUNT_ID --env staging --repo bitach-igp/zuzime
gh secret set WEB_BUCKET --env staging --repo bitach-igp/zuzime
gh secret set WEB_DISTRIBUTION_ID --env staging --repo bitach-igp/zuzime
```

The values are the ones the full deploy takes from the variables of the same names; the bucket and distribution also come from
`terraform output web_bucket_name` and `web_distribution_id` of `envs/staging`. This run reads only the secrets (and the repository
variable `AWS_WORKLOAD_REGION`), and names the missing secret when one is unset.

It writes `.well-known/assetlinks.json` (and `apple-app-site-association` only once the Apple Team ID is real) with the content type and
cache lifetime of a full deploy, invalidates those paths only, and touches no other object. A later full deploy writes the same bytes. It
needs the staging web bucket and distribution to exist. Then check `https://staging.zuzime.com/.well-known/assetlinks.json` as in
`docs/setup/domain.md`: the body, not only the status, because a missing path answers with the landing page.

The API needs the matching origin: the staging Terraform variable, applied by the owner, takes the base64url SHA-256 of the same
certificate. For the certificate in `app-ids.ts` today:

```
auth_android_apk_key_hashes = ["6Vl0JtQM45hmbGNjAJ2VYaJMmgGNjJ8V0nvGJ-w9d9g"]
```

To derive it for another certificate (`apkKeyHash` in `apps/web/src/well-known.ts` does the same):

```
node -e "console.log(Buffer.from(process.argv[1].replaceAll(':',''),'hex').toString('base64url'))" AA:BB:...
```

The Play App Signing certificate, once issued, is added to both `androidCertSha256` and this list.

**The files must be served at `https://zuzime.com/.well-known/...`** (the apex), because that is the domain in the entitlements.
Since T-1178 the Terraform serves the apex as an alias of the web distribution, with no redirect, in both environments (`docs/setup/domain.md`, section on the apex). **Until the owner applies it** (and deploys the site with the real ids), the apex serves nothing and passkeys and links on a device do not work. The `review` build needs the real ids on the **staging** site too (`staging.zuzime.com`), so staging needs the same apply and the same `app-ids.ts` values. Apple also requires the AASA file over HTTPS with no redirect, as
`application/json` (**verify**); `deploy-web.yml` already sets that content type.

Related and also open: `EXPO_PUBLIC_LEGAL_BASE_URL` (optional) is the web base the app builds request links and legal links on.
It is deliberately **not** set in `eas.json`: it must be the apex (`https://zuzime.com`) for a request link to open the app, and
the apex serves nothing until the T-1178 apply and a web deploy. Set it per profile once it does.

Both platforms claim exactly the deep-link paths of `APP_LINK_PATHS` (`apps/mobile/src/deep-links.ts`): `/r` and `/r/*` (the request link,
`/r#token`), `/invite`, `/join`, `/link` (the funding link, `/link?token=`), `/connect/*` and `/auth/social` (the return of a browser
sign-in, section 7), and nothing else (**T-1270**, which supersedes T-1177; **T-2128**). Android lists them in the intent
filter in `app.json`; iOS in the AASA `components` (`apps/web/src/well-known.ts`).

## 3. Build profiles (`apps/mobile/eas.json`)

Each profile sets its build-time values (the API and the environment, and outside `development` the support e-mail) and pins `node`; there are no secrets in the file (a test checks). The app refuses a bad pair at
start (`apps/mobile/src/config.ts`): a `prod` build takes `https://api.zuzime.com` only, no other environment may use that host,
and `staging` and `preview` take an https host under `zuzime.com`.

| Profile | For | Distribution | `EXPO_PUBLIC_APP_ENV` | API |
|---|---|---|---|---|
| `development` | Dev client for the team (T-0059 passkeys need one) | internal | `development` | staging |
| `preview` | Internal testers, ad hoc iOS and APK | internal | `preview` | the standing preview API, `https://preview.staging.zuzime.com` (T-1482) |
| `review` | **The build App Review and Play review get (D4, section 8)** | store | `staging` | staging |
| `production` | The release to the closed cohort and after; submitted for its own store review after the `review` build is approved (section 8) | store | `prod` | `api.zuzime.com` |

`review` is a fourth profile beyond the card's three: an internal-distribution build cannot be submitted to App Review, and the
`production` profile is (by the config rule) bound to the production API. The staging API URL `https://api-il.staging.zuzime.com`
is the host infra creates for staging's Israel market (`api-<market>.<env domain>`, `docs/setup/deploy.md`) **if** staging's domain is
`staging.zuzime.com` and the Israel market is the one to use: both are **dependent on T-0060** (staging has not been deployed). If
they differ, change `eas.json` and `STAGING_API_URL` (`src/config.ts`); a test compares them. The app refuses any URL with a user,
a port (except on this machine), a query, a fragment or a path other than `/v1`, refuses any `zuzime.com` host outside a `prod` build
unless it is under `staging.zuzime.com`, and in `staging` and `preview` builds requires a host under `staging.zuzime.com`.

**The `preview` profile's API (T-1482).** `preview` builds use passkeys on the relying party `app.zuzime.com` (owner decision 2026-12-13), which
staging's API refuses, so the profile points at the standing preview API of `infra/preview` (`standing = true`), a host under staging:
`https://preview.staging.zuzime.com`. It is deployed by `.github/workflows/preview-app.yml` on every push to `main` (and by hand) as its own
role, `zuz-github-preview-app`, with simulators for every vendor and a database that is never dropped (`infra/preview/README.md`). `development`
and `review` keep the staging API. Before a `preview` build works, an operator applies `envs/shared` and `envs/staging` and runs the workflow
once (`specs/tasks/T-1482.md`, out-of-repo steps); until `https://preview.staging.zuzime.com/v1/status` answers, a `preview` build cannot sign in.

**A `production` build is BLOCKED** until the owner has applied `envs/prod` with T-1174: `api.zuzime.com` is an A record to the public ALB,
whose IL API rule also matches it (phase 1 launches IL only; a later market router is a separate decision). The record appears on that apply
and DNS then needs a few minutes; the prod deploy's smoke suite checks `https://api.zuzime.com` once it exists. Do not build, submit or
release `production` before then. The staging twin is `api.staging.zuzime.com`, which staging builds still do not use (they use `api-il.staging.zuzime.com`).
The WAF's large-body exemption for roster imports names `api-il.<domain>` only, so an import over 8 KB through `api.<domain>` is refused; mobile and web do not import rosters.

**Node version (T-1904).** Every profile sets `node` to the version the repository's Dockerfiles use, so the EAS builder does not
pick its own. A test compares the pin with `apps/api/Dockerfile`; bump them together.

**The development client (T-1904).** `expo-dev-client` is a dependency of `apps/mobile`, so a `development` build from a clean clone
needs no install step. Its launcher and menu are compiled into Debug builds only, and only `developmentClient: true` (the
`development` profile) makes EAS build Debug (`:app:assembleDebug` on Android, the `Debug` configuration on iOS); `preview`, `review`
and `production` are release builds. The plugin's own `exp+zuz` URL scheme is switched off (`addGeneratedScheme: false`), because it
would be added to store builds too.

**Over-the-air updates: none.** `expo-updates` is **not installed**, `app.json` has no `updates` block and no profile names a
`channel`, so no build can fetch or run an update (tests pin all three). `expo.runtimeVersion` stays `{ "policy": "appVersion" }`
for the day it is used. Turning updates on is its own card: it adds a native module, changes what runs on a member's phone without a
store review or this repository's release gate, and needs a new build of every profile it covers. Do not run `eas update:configure`,
and answer **no** if `eas build` offers to install `expo-updates` (it asks, with yes as the default, when a profile names a channel
and the package is missing). If `eas` leaves edits in `apps/mobile`, do not commit them; say what it asked for in a card.

What to do about a serious problem in a build members already have (no update can reach it; halt the rollout, switch the surface off by flag, ship a fixed build) is `docs/runbooks/RUN-15-mobile-release-halt.md`.

### Starting a development build on a phone

1. Build it: `mobile-build` with the `development` profile (section 6), or from `apps/mobile`
   `eas build --profile development --platform android` (**H**). Install it from the build's page on expo.dev: open the page or scan
   its QR code on the phone. Android asks you to allow installs from the browser. An iPhone must be registered before the build
   (`eas device:create`, **verify**).
2. On your computer, from a checkout of the repository, run `pnpm install --frozen-lockfile`, then from `apps/mobile` set the two
   variables and start the bundler. The `env` of the build profile is **not** carried into the bundle your computer serves.

   PowerShell:

   ```powershell
   $env:EXPO_PUBLIC_API_URL = "https://api-il.staging.zuzime.com"
   $env:EXPO_PUBLIC_APP_ENV = "development"
   pnpm exec expo start --dev-client --scheme zuz
   ```

   bash:

   ```bash
   EXPO_PUBLIC_API_URL=https://api-il.staging.zuzime.com EXPO_PUBLIC_APP_ENV=development pnpm exec expo start --dev-client --scheme zuz
   ```

3. Put the phone and the computer on the same network, open the installed app and pick the server it lists, or scan the QR code the
   bundler prints.

A `development` bundle signs in as a seeded demo person (`apps/mobile/app/_layout.tsx`, `chooseAuthenticator`), not with the phone's
passkey. Those people exist on the local demo stack (`docs/setup/demo.md`), so against the staging API the app starts and sign-in does
not complete. To sign in on an **Android** phone with a real
passkey, start the same installed build with a staging bundle: set `EXPO_PUBLIC_APP_ENV=staging` and
`EXPO_PUBLIC_SUPPORT_EMAIL` (required outside `development`) beside the staging API address, and run the same start command.
The app then uses the phone's passkeys on `staging.zuzime.com`, which needs that host to serve `assetlinks.json` with the build's
signing certificate and staging's `auth_android_apk_key_hashes` to hold the same certificate's hash. Not run on a phone yet.
An **iPhone** cannot do this with a `development` build: the domain `webcredentials:staging.zuzime.com` is signed into the app when
it is built (`apps/mobile/app.config.ts`, only with `EXPO_PUBLIC_APP_ENV=staging`), so it needs a native build that carries it.

## 4. Apple: H items

1. Enrol the organization (ZuZ LLC) in the Apple Developer Program: legal entity name, a D-U-N-S number that matches, a website on
   `zuzime.com`, a `zuzime.com` e-mail. Lead time is often a week or more (**verify**). Two people get App Store Connect access.
2. Note the **Team ID** (section 2) and put it into `apps/web/src/app-ids.ts`.
3. Register the App ID `com.zuzime.app` with the capabilities **Associated Domains** and **Push Notifications**
   (`eas build` can do this itself with the credentials below). The bundle id cannot be changed afterwards.
4. In App Store Connect create the app record: name Zuz, bundle id `com.zuzime.app`, primary language, SKU.
5. Create an **App Store Connect API key** (Users and Access, Integrations) for EAS, with the App Manager role, and keep the `.p8` file
   out of the repository (section 6).
6. TestFlight: add the internal testers (the team), later an external group for the cohort. The first external build goes through a
   beta review (**verify**).
7. Questionnaires in App Store Connect: App Privacy (section 7), export compliance (the app uses only the system's HTTPS and
   passkey cryptography; answer the encryption question yourself, `ITSAppUsesNonExemptEncryption` is deliberately **not** set in
   `app.json`; **verify** the current wording), age rating (below), content rights, category Finance.
8. Financial-services declarations and the publisher's authority: **verify** with counsel before submitting (rollout plan 3.6).
9. Age rating: the audience is 14 and older, with a guardian's consent under 18, so the age rating questionnaire is answered again.
   Apple's ratings are 4+, 9+, 13+, 16+ and 18+ (**verify** in App Store Connect). None starts at 14, and a rating of 16+ or higher is
   above the age of a holder of 14 or 15.
   Date of the new answers: ______ (**H**: written by the person who gives them).

## 5. Google Play: H items

1. Create a Play Console **organization** account for ZuZ LLC and complete identity verification. A new account may have to run a
   closed test with a minimum number of testers for a minimum number of days before production access (**verify** the current
   numbers). Two people get access.
2. Create the app (done, see Store records below): name ZuZ, package `com.zuzime.app` (entered at the first upload; the package cannot be changed afterwards).
3. Turn on **Play App Signing** at the first upload and read the **App signing key certificate** SHA-256 (section 2). Put it into
   `apps/web/src/app-ids.ts`.
4. Create a **service account** for EAS to upload (Setup, API access) with release permissions, and keep its JSON key out of the
   repository (section 6). The very first upload of an app must be done by hand in the console (**verify**; the API may refuse it).
5. Fill the forms: Data safety (section 7), content rating, target audience (14 and older, with a guardian's consent
   under 18; below), financial features declaration (**verify**; rollout plan 3.6), privacy policy URL (T-0048 page on `zuzime.com`), ads (none), app access (section 8).
6. Internal testing track first; then closed testing with the cohort.

### Target audience

A holder is **14 or older, with a guardian's consent under 18**, and an institution opens the account (the age rule:
`apps/api/src/wallet/per-diem-eligibility.ts` and its test). In Play's target age groups this is **13-15** (which starts a year below
14), **16-17** and **18 and over** (**verify** the groups, and what choosing a group under 18 asks for, in the console).

### Store records (2026-12-29)

The Play app exists: name **ZuZ**, package `com.zuzime.app`, **Free**, app id 4974148571697859463.

Content rating answers given on 2026-12-29:

| Question | Answer |
|---|---|
| User content sharing | Yes (the member-written note on payment requests) |
| Interactions limited to invited people | Yes |
| Block, report or moderation | No |
| Online content | Yes (eSIM and insurance offers) |
| Digital goods | No |
| Cash rewards | No (referrals are counted only; submit the questionnaire again if T-1111 adds ambassador pay) |
| Advertising ID | Not used |

A change in the app that changes an answer means a new questionnaire before that build is released.

A change of audience does too: with the audience at 14 and older (above), the questionnaire is answered again.
Date of the new answers: ______ (**H**: written by the person who gives them).

## 6. Expo and GitHub: H items, and how to produce signed artifacts

1. Create the Expo organization account and a project for `apps/mobile`. From `apps/mobile` run `eas init` once (a person, logged in),
   and commit the `extra.eas.projectId` it writes into `app.json` (the only change an operator makes to that file; it is not a secret).
2. **Create BOTH GitHub environments, `mobile-staging` and `mobile-prod`, WITH their protections, BEFORE this PR is merged and
   before any workflow run.** An environment that a first run creates by itself has no protection at all. Settings, Environments:
   - `mobile-prod` (builds `production`): deployment branches and tags limited to `main` and the tag pattern `mobile-v*`;
     **required reviewers** (two people, not the person who pushed the tag); **Allow administrators to bypass: off**.
   - `mobile-staging` (builds `development`, `preview`, `review`): deployment branches limited to `main` only. Add required
     reviewers here too, or use a separate, lower-privilege Expo robot for this environment, or **accept the risk in writing** (owner):
     an Expo token can queue production builds and run `eas submit` with the store keys stored in Expo, so the same token on an
     unreviewed environment is a way around the `mobile-prod` approval. The safest shape is two Expo robots: the staging one with no
     access to the production credentials, the prod one only in `mobile-prod`.
   - A **tag ruleset** (Settings, Rules, Rulesets, tags) on `mobile-v*`: only named maintainers may create or delete such tags, and
     they cannot be moved.
   Then create an **Expo access token** for each robot and add it as the secret **`EXPO_TOKEN`** on its environment only, never as a
   repository secret, never in a file.
   The workflow's check that the tag is on `main` is a guard against mistakes, **not a security boundary**: a pushed tag runs the
   workflow file as it is at the tagged commit, so only the environment protections and the tag ruleset hold.
3. Store credentials live in **Expo's credential store**, not in GitHub and not in the repository. A person runs, from `apps/mobile`,
   `eas credentials` (or the first interactive `eas build --profile production --platform ios`) and signs in to Apple with the App
   Store Connect API key; EAS then creates the distribution certificate and provisioning profile. For Android the first
   `eas build --platform android` creates the **upload keystore** in the credential store; download a backup once and keep it in the
   organization's password manager (**H**). Add the Play service account key the same way.
4. Build with the workflow, not from a laptop, so every store build comes from `main`:
   - Actions, `mobile-build`, **Run workflow from main**, choose the profile and platform; or
   - push a tag `mobile-v<major>.<minor>.<patch>` on a commit that is on `main` (builds `production` for both platforms).
   The workflow checks the release files (`src/config.test.ts`), refuses a `production` build while the site ids hold a placeholder,
   and queues the build on EAS with `--no-wait`. It never submits. It never runs for a pull request, a fork or a branch push.
5. The signed artifact is a `.ipa` and an `.aab` (store) or an installable `.apk` (preview) on expo.dev. Upload to TestFlight and Play
   internal testing with `eas submit` run by a person, or by hand through the consoles.
6. **Bumping the EAS CLI.** `mobile-build.yml` pins `EAS_CLI_VERSION` to an exact release (27.11.0, published 2026-11-19; the
   version published on 2026-12-02, 28.0.0, was too new). Pin only a release at least 14 days old, found with
   `npm view eas-cli time --json`, change it in the workflow, and run `node --test tools/release/*.test.mjs` (the guard test pins
   the number too, so a bump is a deliberate two-file change). A lockfile-pinned `eas-cli` devDependency of `apps/mobile` is the
   better end state; not done here because it changes the lockfile.
7. First end-to-end check for a person (rollout plan 2.1): one `eas build` per platform completes and installs. **Not done.**

Version numbers: `appVersionSource` is `remote` and `production` auto-increments the build number on EAS; the marketing version is
`expo.version` in `app.json`.

## 7. Privacy: the one source table for the store labels (rollout plan 3.3)

This table is the single source for Apple's App Privacy answers and Google's Data safety form, and for `expo.ios.privacyManifests` in
`app.json` (a test checks the manifest against the rows that are collected in phase 1). It is a **draft by the agent pipeline from the code and the
plan**, not from a review of the deployed API's stored fields or of the T-0059 bindings: **H must confirm each row against what is
really collected before filling either form.** Nothing is used for tracking or advertising, and no data is sold or shared with
third parties for their own use. Where a service provider processes data for us (the bank partner, SMS and e-mail delivery) Apple
and Google treat that as collection by us, not as sharing (**verify** the current definitions).

| Data | Why collected | Apple manifest type | Apple label | Google Data safety type | Linked to the person | When | Source in code |
|---|---|---|---|---|---|---|---|
| Name | Account, sending and receiving, receipts | `NSPrivacyCollectedDataTypeName` | Contact Info, Name | Personal info, Name | Yes | Sign-up and profile | `apps/mobile/app/settings/name.tsx` |
| E-mail address | Account, receipts, notices, the account's owner details; the member's own address is stored sealed | `NSPrivacyCollectedDataTypeEmailAddress` | Contact Info, Email Address | Personal info, Email address | Yes | Not collected in phase 1 by the app: the member's own address is collected on the web join page, not by the app, unless T-1759 is in the build; a funder's invitation by e-mail reads the invitee's address only while `billing.stripe` or `wallet.funderLink` is on | `apps/web/app/welcome/page.tsx`, `apps/api/src/institutions/join/public-submit.ts`, `apps/mobile/app/funder/invite.tsx`, `apps/mobile/app/funder/link-invite.tsx` |
| Date of birth | A holder is 14 or older, and under 18 needs a guardian's consent; it is also one of the account's owner details, which go to the bank partner when the account is opened. Stored sealed | `NSPrivacyCollectedDataTypeOtherDataTypes` (**verify** the Apple type) | Other Data, Other Data Types (**verify**) | Personal info, Other info (**verify**) | Yes | Not collected in phase 1 by the app: it is collected on the web join page, not by the app, unless T-1759 is in the build | `apps/web/app/welcome/page.tsx`, `apps/api/src/institutions/join/public-submit.ts`, `apps/api/src/me/funding-details.ts` |
| Phone number | Sign-in code, recipient lookup, notices | `NSPrivacyCollectedDataTypePhoneNumber` | Contact Info, Phone Number | Personal info, Phone number | Yes | Sign-up; a recipient's number is typed, or picked while `p2p.contactPick` is on, only in the send and invite screens, which need `p2p.enabled` or `phase1.recipientInvite`, and a funder's invitation screens also take a number, while `billing.stripe` or `wallet.funderLink` is on | `apps/mobile/app/(auth)/signin.model.ts`, `apps/mobile/app/funder/invite.tsx`, `apps/mobile/app/funder/link-invite.tsx` |
| User ID and passkey (the account's party id, session tokens, the passkey's credential id and public key) | Account, sign-in, session | `NSPrivacyCollectedDataTypeUserID` | Identifiers, User ID | Personal info, User IDs | Yes | Sign-up and every sign-in | `apps/mobile/src/session.ts`, `apps/mobile/src/secure-session.ts`, `apps/mobile/src/native-passkeys.ts` |
| Device and install id, device model, language, push token | Passkey and session binding, fraud limits, a label for the passkey in the device list, the language of the sign-in code, push delivery | `NSPrivacyCollectedDataTypeDeviceID` | Identifiers, Device ID | Device or other IDs | Yes | After sign-in: the install id rides with every passkey step, and with the start and the exchange of a sign-in with Apple or Google while `auth.social.enabled` is on; the device model (the hardware name, never the owner's name for the phone) is sent with the passkey registration and shown in the device list; the language (`en` or `he`) goes with the sign-in code request and the consent; the push token is registered after sign-in and removed on sign-out through `POST` and `DELETE /me/push-token` (T-1255 and T-1258; the APNs key and FCM credentials are a person's, in Expo, H) | `apps/mobile/src/session.ts`, `apps/mobile/src/device.ts`, `apps/mobile/src/native-device.ts`, `apps/mobile/app/(auth)/sign-in.tsx`, `apps/mobile/src/api.ts`, `apps/mobile/src/native-push.ts` |
| Referral code | Link a new account to the member whose code it carries | `NSPrivacyCollectedDataTypeOtherUserContent` | User Content, Other User Content (**verify**) | App activity, Other user-generated content (**verify**) | Yes | Sign-up, when the member types a code or opens a link that carries one; the API records the attribution only while `growth.referral` is on | `apps/mobile/app/(auth)/signin.model.ts`, `apps/api/src/referral/referral.ts` |
| Consent record (the document versions accepted, the device id and the locale, en or he) | Evidence that the member accepted the legal text in force | `NSPrivacyCollectedDataTypeDeviceID` (the device id, as in the row above) | Identifiers, Device ID (as above) | Device or other IDs (as above) | Yes | At sign-up and when a new version of a document is in force; the record holds no IP address | `apps/mobile/src/consent.ts`, `apps/api/src/legal/routes.ts`, `apps/api/src/legal/service.ts` |
| OS version and platform (sent as the wallet provisioning device label) | Add a card to the phone's wallet | `NSPrivacyCollectedDataTypeDeviceID` | Identifiers, Device ID (as above) | Device or other IDs (as above) | Yes | When `card.pushProvisioning` is on: when the member adds a card to the phone's wallet | `apps/mobile/app/card/index.tsx`, `apps/mobile/app/card/card.model.ts` |
| Recipient profile (category, program, and a free-text "Israel connection") | Say who the member is to Israel, for the send and qualification features | `NSPrivacyCollectedDataTypeSensitiveInfo` | Sensitive Info | Personal info, Other info (and Political or religious beliefs when a category names a religious role: **verify**) | Yes | When `phase1.recipientProfile` is on: the sign-up step and "Your Israel profile" in Settings | `apps/mobile/app/(auth)/profile.model.ts`, `apps/mobile/src/api.ts` |
| Qualification review (asking for a review sends no body: the server records the request against the account; the app reads back the status, reason category and date) | A member asks compliance staff to review whether they qualify as a recipient; it gates no money | `NSPrivacyCollectedDataTypeOtherDataTypes` (**verify** the Apple type) | Other Data, Other Data Types (**verify**) | Personal info, Other info (**verify**) | Yes | When `phase1.qualification` is on: "Your qualification" in Settings, and the read that decides whether Home and Settings show its row | `apps/mobile/app/settings/qualification.tsx`, `apps/mobile/app/settings/qualification.model.ts`, `apps/mobile/src/api.ts` |
| Financial info (balances, transfers, payment methods as the API stores them; never card numbers in the app) | The product's money features, when switched on | `NSPrivacyCollectedDataTypeOtherFinancialInfo` | Financial Info, Other Financial Info (and Payment Info if the bank partner's flow collects it in the app: **verify**) | Financial info, Other financial info | Yes | Not collected in phase 1: the money screens appear only while the wallet or card capability is on (`wallet.enabled`, `card.virtual`, `p2p.enabled`) | `apps/mobile/app/(tabs)/home.model.ts` |
| Network address, stored (the caller's address, with a fee authorization and with its revocation) | Evidence of the member's authorization of the monthly fee | `NSPrivacyCollectedDataTypeOtherDataTypes` (**verify** the Apple type) | Other Data, Other Data Types (**verify**) | Device or other IDs (**verify**) | Yes | When `billing.monthlyFee` is on: at grant and at revoke | `apps/api/src/billing/fee-authorization-handlers.ts`, `apps/api/src/billing/fee-authorization.ts` |
| Network address, sent for a hosted load (read from the connection and passed to the bank partner; not stored on the transfer) | The bank partner's consent record for a hosted load | `NSPrivacyCollectedDataTypeOtherDataTypes` (**verify** the Apple type) | Other Data, Other Data Types (**verify**) | Device or other IDs (**verify**) | Yes | When `wallet.enabled` is on: when the member starts a hosted load | `apps/api/src/wallet/handlers.ts`, `apps/api/src/wallet/loads.ts` |
| Network address, sent for a US bank application (the requester's address, passed to the bank partner) | An institution's application form | `NSPrivacyCollectedDataTypeOtherDataTypes` (**verify** the Apple type) | Other Data, Other Data Types (**verify**) | Device or other IDs (**verify**) | Yes | When `institutions.usBanking` is on: when staff link an institution's US bank | `apps/api/src/institutions/us-banking.ts` |
| A picked contact (name, number) | Choose who is paid: the member chooses one number in the phone's own picker and the app has no access to contacts; the number goes to the API only when the member presses Continue, as a typed one does, and the lookup stores nothing | none | Contacts: not collected (**verify**) | Contacts: not collected (**verify**) | | Not collected in phase 1: the contacts button shows only while `p2p.contactPick` is on | `apps/mobile/src/native-contact-picker.ts`, `apps/mobile/modules/contact-picker/index.ts` |
| A scanned pay code (the text in a QR code) | Fill in who is paid; it is read on the phone and no image is collected | none | Camera: no image collected | Photos and videos: not collected | | Not collected in phase 1: the scan button shows only while `p2p.scanCode` is on | `apps/mobile/src/scanner.ts` |
| Usage data of the barcode library (Android) | The library that reads the code may report its own usage and diagnostics to its publisher: check the publisher's data statement for the version in the build (**verify**) | none | Android only | App info and performance; Device or other IDs (**verify**) | **verify** | When `p2p.scanCode` is on: when the member scans (**verify** against the publisher's data statement) | `apps/mobile/src/native-bindings.native.ts` |
| Identity documents, selfie | KYC for money features | not in the app: **verify** whether the provider's flow runs in the app (T-1112) and add the type if so | (Sensitive Info, Other) | (Personal info, Other) | Yes | Not collected in phase 1 | |
| Diagnostics, crash logs | No analytics or crash SDK is bound | none | none | none | | Not collected in phase 1 | `apps/mobile/package.json` |

How to read the **When** column: a row that starts "When `flag` is on" is added to the manifest and to both store forms before that flag is
turned on; a row that starts "Not collected in phase 1" is listed so the forms answer it, and its type stays out of the manifest. A flag named in
a "Not collected in phase 1" row (e-mail address, financial info) MUST NOT be turned on before the manifest change, a native build and the updated store forms. `p2p.contactPick` needs no manifest change (a picked number is the type of the Phone number row, already declared). It MUST NOT be turned on before a native build with the picker is in the stores and the store forms are checked (**verify**). The
manifest in `app.json` names exactly the types of the rows that are collected in phase 1, and every row that collects data cites a source
file (a test in `apps/mobile/src/config.test.ts` checks both). The API also counts passkey sign-in requests per source address for a rate
limit: only a keyed hash of the address is kept, in a counter with no account id, which is swept after its window
(`apps/api/src/auth/rate-limit.ts`); confirm the form answer for it with the rows above (**verify**).

The web join page (`apps/web/app/welcome`) is not the app: what only it collects stays out of the manifest (**verify** whether either
store form counts it). A build that holds the funding-details screen (T-1759) collects the e-mail address and the date of birth in the
app: both rows, the manifest and both store forms change before that build is submitted.

Qualification evidence (`phase1.qualificationEvidence`): the app has no screen that uploads it and no document or image picker, so nothing is declared for it (a test in `apps/mobile/src/config.test.ts` checks this).

Security practices answers (Google): data encrypted in transit (yes); a way to request deletion (yes: close account, `app/settings/close.tsx`;
closing erases the member's contact data, T-1261, behind `phase1.accountErasure`, off until counsel confirms). What closing erases: the phone
(sealed value and blind index), the display name, the funding details, the recipient profile, the passkeys and the devices (push tokens), and the sessions
are revoked. What it keeps, and why: every ledger row, transfer and audit entry (money records under legal retention, keyed by a party id that no longer
leads to contact data); identity checks and qualification evidence (retention, T-1219); the recipient-profile history (insert-only, left out until the
owner answers); the OTP rows (no party id; `otp_session` rows expire within minutes, `otp_start` is a retained rate counter). Required-reason API entries in `app.json` (user defaults, file timestamp,
boot time, disk space) are the set the React Native and Expo runtime need (**verify** against the build's own generated report, and
against each module T-0059 adds).

Required-reason API check for the T-1254 modules (`expo-device`, `expo-clipboard`), to confirm against the build's own
generated privacy report (not yet run; a real build is the desktop's): the app's own code calls none of those APIs through them. `expo-device`
reads the model, OS version and device type (uptime, memory and disk are exposed by the module but never called); `expo-clipboard` only
writes a string. Any category the generated report shows beyond the four already in `app.json`
is a review item before submission, not a guess made here.

Permission strings in `app.json`: since T-1922, the camera (scan a pay code; the `expo-camera` plugin
writes it). Its Hebrew text is in `apps/mobile/locales/he.json` (a draft, in the open Hebrew copy review), with
`CFBundleAllowMixedLocalizations`; Android shows its own words. **No contacts, photo library, microphone, Bluetooth, Face ID or tracking
string is declared**, because no code uses them (step-up is a passkey, and system passkey prompts need no Face ID string); adding
one, or `USE_BIOMETRIC` on Android, is a decision for T-0059 only if it binds `LocalAuthentication`. Android declares
`POST_NOTIFICATIONS` and, since T-1922, `CAMERA`, with `RECORD_AUDIO`, `ACCESS_FINE_LOCATION` and `ACCESS_COARSE_LOCATION` blocked.
The camera is asked for only when the member presses Scan, and no picture is
taken or kept. T-0059 must remove any of these its bindings turn out not to use: an unused permission string is a review question.

A build with the camera permission goes to the stores only for the release that switches `p2p.scanCode` on; the flag is switched on once
that build is in the stores.

A permission string and the privacy manifest are part of the native build: a change to either reaches members with a new native build and
its store submission, not with an over-the-air update. The first build after T-2200 needs the Apple privacy label and the Google Data
safety form to match it: check both against the table above before that build is submitted.

### The sign-in browser (T-1919)

"Continue with Apple" and "Continue with Google" open the phone's own sign-in browser. Two native modules serve it, both pinned exactly
and loaded only by `apps/mobile/src/native-bindings.native.ts`:

- `expo-web-browser` 58.1.0 opens `ASWebAuthenticationSession` on iOS and a custom tab on Android, and answers the address it ends on.
- `expo-crypto` 58.0.9 gives the 32 random bytes of the verifier and its SHA-256.

Neither has a permission, a permission string or a privacy manifest of its own, and neither needs an entry under `plugins` in `app.json`.
The required-reason check above applies to both: confirm it against the build's own generated report. A development client made before
these modules were added does not hold them: make a new one before running this code on a phone.

The return address is `https://zuzime.com/auth/social` (T-2129), the fixed address the API sends the browser to (`SOCIAL_APP_ADDRESS` in
`apps/api/src/auth/social-flow.ts`). The app claims that exact path (T-2128), and accepts exactly that address back from the browser; an
address on the `zuz` scheme is refused. As a link it moves nothing in an open app, with or without a query, and an app launched by it starts
at home. Where the app does not take the link, the site serves a static page there (`apps/web/app/auth/social/page.tsx`) that says to go
back to the app and try again; on Android, coming back to the app ends that try as cancelled, and a new try starts a new flow. What is
registered at Apple and Google is the API's own callback, never this address.

The sign-in buttons show only while the API lists both providers (`auth.social.enabled`). Those, and the buttons in settings that add a
provider, are there only on a phone that can take the https return: Android, and iOS 17.4 or later. They are never on the web build.
Elsewhere the passkey is offered as before.

**Phone checks (H)**, done before the flag goes on for members: on one iPhone and one Android phone with a build that holds the modules, in
a test environment where the flag is on and the test member has linked both accounts:

1. Each provider signs the linked member in, and the app goes on as after a passkey.
2. Cancel on the provider's page, and closing the browser, each return to the sign-in screen with no message and the passkey button ready.
3. The browser closes by itself after the sign-in; on Android also look at the list of recent apps.
4. An Apple or Google account linked to nobody gets the line that says to sign in with the passkey first.
5. Stop the app while the browser is open, then finish on the provider's page: the app starts on the sign-in screen, signed out, with the
   passkey button ready.
6. On Android, leave the provider's page for another app (a code from an authenticator) and come back to the page through the recent apps.
7. The two buttons in light and dark, in English and Hebrew, and at the largest text size. A designer compares both marks, the outlines
   and the text size with Apple's and Google's current button rules and kits.

## 8. How an Apple or Google reviewer sees the app (decision D4, taken 2026-12-03)

**Approach:** submit the **`review`** build, which is a store-distribution build **pointed at staging, with the simulators on**,
together with plain review notes. The app has no knowledge of simulators; staging runs them. (Production binds `PROVIDER_AUTH_OTP=eum-sms` and the real passkey leg: the simulated `auth` port has no flag of its own and accepts one fixed code for every phone number, so T-1176, in `assertProdSimulatorsSafe`, accepts only a bound code leg there. Other simulator ports may still run in production while their live flags are off. Section 0 lists what is set in the AWS account before `eum-sms` is bound.) On staging a reviewer could use every screen that is on, without real money,
real KYC or a real bank, **once they can sign in, which still waits on the items listed under "Sign-in" below**.

The `production` build is submitted for its own store review after the `review` build is approved on both stores (rollout plan section 8 item 1, decision H1); release is under our control.

What the reviewer sees:

- The money features (add money, wallet, send, card, donation receipt) are **dark by default and hidden by the capability gate**:
  `GET /me/capabilities` reports them off, and the app shows no button and no "coming soon" text for an off feature (T-1113, T-1173).
  Flags are global (`config/flags.json`).
- **There is no per-account flag override today, and nothing may be promised to a store about one.** The review notes must say
  the build shows the phase 1 features that are switched on for everyone, and must not claim that a reviewer's account has features
  others do not. If Apple or Google asks to see money movement, the answer is a **demo video from staging with the money flags on in
  staging**, an owner decision per request, not an account setting. If the owner later wants a reviewer-only override, that is a new
  card with its own review (it is an authorization feature).
- **Sign-in (owner decision R2, 2026-12-07): the real WebAuthn passkey leg on staging, with the simulated one-time code.** A reviewer
  cannot be handed a passkey, so there is no review account and no back door. Staging runs the auth port as a hybrid (T-1213): the
  one-time-code leg stays simulated (one fixed code for every phone number, `SIM_OTP_CODE` in `packages/ports/src/auth.simulator.ts`)
  and the passkey leg is the real WebAuthn adapter, bound to the relying party `staging.zuzime.com` (T-1214: the staging API and
  worker get `PROVIDER_AUTH_PASSKEY`, `AUTH_RP_ID` and `AUTH_ORIGINS` from `infra/terraform/envs/staging`; the `review` build adds
  `webcredentials:staging.zuzime.com` to its associated domains through `apps/mobile/app.config.ts`, and no other profile claims staging; the `preview` build adds only `webcredentials:app.zuzime.com`, its own relying party, T-1253). The
  flow a reviewer follows, on any phone: choose Create account, enter any phone number, enter the staging code from the review
  notes, then accept the system "Create a passkey" sheet. Later launches use "Sign in with passkey". "Can't use passkey?" runs
  one-time-code recovery with the same code. Production is untouched: it binds `eum-sms` for the code leg and never the simulated one.
  **What still blocks it** (none of these is code in this card):
  - **T-0059**, native passkeys in the app: until they exist the app cannot show the system sheet.
  - **T-0060**, staging's first deploy, with `var.domain` = `staging.zuzime.com` (any other domain fails the API's rpId rule at boot,
    on purpose), and the owner's apply of `envs/staging`; no `terraform apply` runs from a session.
  - **The person-held ids** (T-0058): the Apple Team ID in `apps/web/src/app-ids.ts`, so the staging apex serves a real
    `apple-app-site-association` (T-1178). `assetlinks.json` can be published alone before that (section 2, T-1903).
  - **The Android hash list**: `auth_android_apk_key_hashes` (a staging Terraform variable, default empty) takes the base64url
    SHA-256 of each signing certificate, 43 characters, one `android:apk-key-hash:` origin each. While it is empty only the https
    origin is allowed and **Android cannot complete a passkey yet**; iOS is not affected. The upload key's value is in section 2
    (T-1903); the Play app-signing key hash is a person's to supply.
  **Store-policy risks, not verified** (design doc `docs/ops/t-1175-review-signin-design.md` section 6; check the current text per
  section 9): whether App Review accepts a passkey-only sign-in as the "demo account", a reviewer device or Apple ID with no passkey
  support, an Android emulator or a device with no screen lock (passkey creation can fail there), and the same for Play's "App
  access" declaration. The mitigation is a short **screen recording of the whole flow in the review notes** as the fallback; a path that
  skips the passkey is exactly the back door R2 rejects, so there is none.
- Staging data is not real; the notes say so. Staging must be up for the whole review window (a stable HTTPS URL, rollout plan 1.4).

**Review notes:** the text for the three console fields (App Store Connect "Notes for review" and "Sign-in required", Play "App access") is one source file, `docs/setup/store-review-notes.md` (T-1265), in English, with each blank a person fills written as an `H:` label in double square brackets (the one-time code, the screen-recording link, the review contact, the support address, and a confirm per "on" row). `tools/store-review-notes.test.mjs` holds each block to its field limit (**verify** both limits), keeps the simulator code and any number or secret out of the file, and checks every claim against `config/flags.json`. This section keeps the reasoning; the file carries the words. H owns and edits the notes and pastes them. Deletion is described as `listing.json` does ("Home, Settings, Close account"), with no erasure claim while `phase1.accountErasure` is off.

Rejections are logged one line each in `docs/ops/store-review-log.md` (rollout plan 4.3).

### Listing text (T-1262)

The store text (name, subtitle, promotional text, description, keywords, Play short and full description, in English and Hebrew) and the support, privacy and marketing URLs are one file, `apps/mobile/store/listing.json`. `tools/store-listing.test.mjs` checks it against the store limits (one table at the top of the test; **verify** each number against the current App Store Connect and Play Console help before the first submission) and bans anything a reviewer could read as an off feature or a promise. **H pastes it into both consoles and owns any change**: edit the file first, run `node --test tools/store-listing.test.mjs`, then paste. The text claims only what the phase 1 build shows with every money flag off, and says money features are not in this release. The Hebrew is a draft, unreviewed by a native speaker. Open owner questions are in the PR for T-1262 (subtitle and one-sentence pitch, the support URL and whether that page is served on the apex, the account-deletion web link Google asks for, deletion wording while `phase1.accountErasure` is off).

## 9. Verify before the first submission

- Current App Store Review Guidelines and Play policy on: financial apps and money transmission declarations, hidden or dormant
  features, minimum functionality, in-app account deletion, review accounts, and login credentials for reviewers.
- Current Apple privacy manifest and required-reason API list; the report Xcode or EAS produces for the first real build.
- The AASA and assetlinks files at `https://zuzime.com/.well-known/` as the stores fetch them (HTTPS, no redirect, correct content
  type), with the real Team ID and fingerprint; then on a real iPhone and a real Android phone: a passkey ceremony and each of `/r#token`,
  `/invite?token=`, `/join?token=` and `/connect/<id>` opening the app (T-0059; a row in T-1259's handoff).
- The staging API host in `eas.json`; the EAS CLI version pinned in `mobile-build.yml` (`EAS_CLI_VERSION`) against what EAS requires.
- That both GitHub environments exist WITH their protections (section 6, step 2) and the tag ruleset is on, before the first run;
  that `EXPO_TOKEN` is on each and `mobile-prod` has required reviewers and administrator bypass off.
- That `api.zuzime.com` resolves and serves the API (T-1174: created by the owner's apply of `envs/prod`) before any `production` build.
- Account deletion truly deletes or anonymises (rollout plan 3.2): what closing erases and what it keeps is in section 7 (T-1261); the flag `phase1.accountErasure` stays off until counsel confirms retention. Whether it is on for the first submission, and whether accounts closed while it was off get erased later (there is no backfill), are owner questions.
- One `eas build` per platform for the `review` profile, installed on a real device, before the cohort sees anything.
