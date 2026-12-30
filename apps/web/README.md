# apps/web

The public static site on `app.<domain>` (T-0048): a minimal landing page, a support contact, the versioned legal pages and the
domain-association files that passkeys, universal links and Apple Pay need. A Next.js static export (`output: 'export'`): no server,
no cookies, no analytics, no third-party scripts, no web fonts. (The parent portal is out of scope; funders use the app.)

## Pages

| URL | What |
|---|---|
| `/` | Landing, English and Hebrew, links to support and the legal index. Its one line, also the description for search, says what phase 1 does: a US dollar account and a virtual card that a non-profit funds. `NOT_OFFERED` in `src/copy.ts` lists what no page may offer, and `src/build.test.ts` holds every built page to it except `/r` and the two `/payment` pages (T-2313) |
| `/support` | `mailto:` link; the address is the constant `SUPPORT_EMAIL` in `src/site-config.ts` |
| `/delete-account` | How to close the account in the app (the store listing links it); the support contact; no statement about data (the slot in `src/copy.ts`) |
| `/auth/social` | The https return address of a browser sign-in (T-2128), for a phone where the app did not take the link: says to go back to the app and try again. No script of its own beyond `/lang.js`, `no-referrer`, `noindex`, nothing from the address is shown |
| `/payment/done`, `/payment/not-completed` | The end of a hosted payment (T-2095). Anyone can open them, so neither says that money arrived: both send the reader to the app, which shows the payment. No script of their own beyond `/lang.js`, `no-referrer`, `noindex`, nothing from the address is read or shown, linked from no page, and not among the paths the app claims |
| `/welcome` | The join page (T-2079, REQ-INS-031): a person an organization added confirms a phone and gives five details, with no app. Six steps marked `data-join`, all hidden, under one line that asks for JavaScript; the script is T-2080. `noindex`, `no-referrer`, linked from no page, and not among the paths the app claims. All its copy is `src/join-copy.ts`; the notice in the partner step has a version, which `JOIN_NOTICE` chooses, and new wording needs a new one. The logo, `public/welcome-logo.png`, is cut from `apps/mobile/assets/splash.png` |
| `/legal` | Index of the documents published in this build |
| `/legal/<docKey>` | One page per published kind: `terms` and `privacy` always; `cardholder`, `esim`, `insurance`, `p2p`, `funder` only when published (T-1697) |
| `/.well-known/apple-app-site-association`, `/.well-known/assetlinks.json` | Rendered from `src/app-ids.ts` |
| `/.well-known/apple-developer-merchantid-domain-association` | Stripe's Apple Pay file, from `STRIPE_APPLE_PAY_DOMAIN_FILE` |

### Legal URL shape (decision)

The app links `/legal/<docKey>?lang=<locale>` (`apps/mobile/src/consent.ts`, from `EXPO_PUBLIC_LEGAL_BASE_URL`). A static host ignores the
query, so there is ONE page per `docKey` with both languages in the HTML (each in a `<section lang dir>`), and `public/lang.js` (same
origin, 10 lines) reads `?lang=` and shows that language and sets `<html lang dir>`. Without JavaScript both languages show, one after
the other. The query is a display hint only. Because CloudFront has no rewrite, the deploy uploads `legal/terms.html` under the key
`legal/terms` as well. Documents are rendered at build time as plain text (React text nodes, `white-space: pre-wrap`): nothing in a body is parsed.

## Build configuration (read at build, missing means the build fails)

| Variable | Meaning |
|---|---|
| `WEB_ENV` | `local`, `staging` or `production`. Outside `local` the build refuses placeholders. |
| `LEGAL_API_URL` | API base with `/v1`; the build fetches `${LEGAL_API_URL}/legal/documents`. https outside `local`. |
| `STRIPE_APPLE_PAY_DOMAIN_FILE` | Path of the file Stripe issued for the domain. Optional in every environment (T-1166); unset, the file is not published. A set value must be a readable, non-empty file. |
| `JOIN_NOTICE` | The version of the join page's notice (T-2099): `partner-email-v1` (an email from the banking partner follows an approval, and an organization funds the account) or `account-funding-v1` (the line about funds alone). Unset or empty is `partner-email-v1`; any other value fails the build. The page sends its version with a submission, so deploy an API that knows the version first. |

The build FAILS (fail closed) if the fetch fails, the answer is malformed or a listed document is malformed, or `terms` or `privacy` has no published version. The other five kinds are optional (T-1697): a kind with no published version gets no page and no link in the legal index, and `src/build.test.ts` checks that no page links to a page that was left out and that every address of `apps/mobile/store/listing.json` on the product origin is a built route.

```sh
pnpm --filter @zuz/tokens build
WEB_ENV=local LEGAL_API_URL=http://localhost:3000/v1 pnpm --filter @zuz/web build   # writes apps/web/out
WEB_ENV=local LEGAL_API_URL=http://localhost:3000/v1 pnpm --filter @zuz/web dev
```

`pnpm build` at the repository root also builds this app and so needs these variables; `turbo.json` declares them (and `out/**`) for `@zuz/web#build`, because Turbo's strict env mode would otherwise strip them.

## Placeholders a person must set

`src/app-ids.ts` holds `iosBundleId` and `androidPackage` (`com.zuzime.app`, T-0058) and `androidCertSha256` (the upload key certificate, T-1903; add the Play App Signing certificate when Google issues it), and, as a PLACEHOLDER (not invented), `appleTeamId`; see `docs/setup/mobile-release.md` for where each comes from. `src/site-config.ts` holds `SUPPORT_EMAIL` and `JOIN_APP_URL` (the company site until a store listing exists, T-2274). A `staging` or `production` build fails naming each placeholder field until it is real
(Team ID: 10 upper-case alphanumerics; fingerprint: 32 colon-separated hex bytes). The ids must equal `apps/mobile/app.json` (a mobile test checks it).

## Deploy

`.github/workflows/deploy-web.yml` (manual, `staging` or `prod`): builds, assumes the deploy role through OIDC, uploads `out/` with explicit
content types and cache control, invalidates CloudFront. GitHub environment variables: `LEGAL_API_URL`, `WEB_BUCKET`,
`WEB_DISTRIBUTION_ID` (from `terraform output web_bucket_name` / `web_distribution_id`), and optionally `STRIPE_APPLE_PAY_DOMAIN_FILE_CONTENT` (optional in every environment, T-1166; unset, the file is not published) and `JOIN_NOTICE`.
`apple-app-site-association` has no extension and is uploaded as `application/json`.
With `associations_only` (staging only, T-1903) it publishes just the `.well-known` association files that have real ids, without building the site; that run reads `AWS_CI_ROLE_ARN`, `AWS_STAGING_ACCOUNT_ID`, `WEB_BUCKET` and `WEB_DISTRIBUTION_ID` from secrets of the `staging` environment (`docs/setup/mobile-release.md`, section 2).

The product origin, the origin of `marketingUrl` in `apps/mobile/store/listing.json`, MUST be served from the bucket this workflow publishes to (`WEB_BUCKET`, behind `WEB_DISTRIBUTION_ID`): every other address in the listing on that origin is a route of this site, and `src/build.test.ts` checks them against the build, not against the host.

## Known limits

- The legal pages are frozen at build time, but the API serves the version in force *now* (a version may have a future `effectiveAt`). A new
  version therefore shows on the site only after the next deploy. After a version is published, and again on the day a future-dated one
  takes effect, run `deploy-web` for each environment. A scheduled run was not added: the workflow needs the `prod` reviewers' approval, so
  a cron would only queue approval requests. Dates are shown in Israel time (Asia/Jerusalem).
- The set of pages is frozen at build time too: a legal kind published after the last web deploy has no page, and no entry in the legal index, until the next `deploy-web` run.
- The apple-app-site-association `applinks` claims exactly the app's deep-link paths (`/r`, `/r/*`, `/invite`, `/join`, `/link`, `/connect/*`, `/auth/social`; T-1270, T-2128), the same as the Android filter; every other path opens in the browser.

- `module.web`'s CSP is `script-src 'self'`; Next's small inline bootstrap scripts are blocked by it. The pages are complete static HTML and
  need no hydration, so nothing visible depends on them. Do not add interactive components without changing the CSP.
- The 403/404 to `/index.html` rule in the CDN means an unknown path shows the landing page with status 200.
