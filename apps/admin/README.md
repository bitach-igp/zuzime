# apps/admin

Next.js back office (passkey sign-in; no VPN), areas A01-A08.

## Access (T-0116, REQ-AUTH-009)

`proxy.ts` runs in front of every request. There is no VPN and no IP gate (T-1499, owner answer 8): the console is protected
by the passkey sign-in, step-up and (from T-1500) the WAF. The session cookie (the Identity Center ID token, ES256, verified against
`ADMIN_OIDC_JWKS_URL`) must carry a phishing-resistant `amr` (`hwk`, `fido`, `webauthn`), or the
admin is sent to `/auth/sign-in` with the reason; only the sign-in flow itself is exempt. The pure gate is `src/auth/proxy.ts`; the OIDC
code flow is `app/auth/{start,callback}`. All config is required at boot (`src/config.ts`), except the five
`ADMIN_OIDC_*` keys, which are all or none (T-1507, ADR-020); a stale `ADMIN_VPN_CIDRS` in the environment is ignored. Deployed environments set none: no external
identity provider exists for the first apply, so sign-in is closed. Every gated path redirects to
`/auth/sign-in?reason=sign_in_unavailable` ("Staff sign-in is not available yet."), and `/auth/start` and
`/auth/callback` answer a 404 problem. It stays closed until ADR-020's
passkey sign-in ships. The local demo and the screenshots stack keep passing all five (the simulator issuer).

The browser's address (`browserIpFrom`, `src/auth/client-ip.ts`) is the last `x-forwarded-for` entry, the one the console's own load balancer appended; earlier entries are
client-supplied and never count, and `x-real-ip` is not read. It is used only to forward to the API (T-1490); the WAF and the API's limiters are what count it.

## Areas built

| Card | Area | Where |
| --- | --- | --- |
| T-0901 | Shell, A01 Customer 360 (masked identity, KYC, balances, cards, cases, consents, grants, audit) | `app/layout.tsx`, `app/customers/` |
| T-0902 | A07 Providers & flags: bindings, switch-on checklist (release gates, Tab 3 §11), two-person flip, kill switch | `app/providers/`, `src/providers/` |
| T-0904 | A02 alert queue, A03 complaints with SLA timers (ack 2 / resolve 15 business days, red at day 13) and the bank CSV export | `app/compliance/`, `src/compliance/` |

## Data (ADR-013)

Screens read and write through the `AdminData` port (`src/data/types.ts`), chosen once by
`ADMIN_DATA`:

- `api` (everywhere but local and preview): `src/data/http.ts` calls `/admin/*` on the API through
  the typed SDK. One API runs per market on one shared database (T-0913): club-wide data (customers,
  complaints, alerts, flags, audit, FX rates) comes from the IL API (`ADMIN_API_URL_IL`); provider
  bindings come from each configured market's own (`ADMIN_API_URL_IL`, required, and `ADMIN_API_URL_US`, optional, each with `/v1`; without the US URL the console has no US market: bindings and provider rows list IL only and a US-targeted call answers `UNAVAILABLE`, never reaching the IL API; T-1180), and
  a staff action that calls a provider goes through `apiFor(market)` to the member's market. Each call carries a 5-minute ES256 staff token signed with the console's own key
  (`ADMIN_API_SIGNING_KEY`, a private P-256 JWK; `ADMIN_API_SIGNING_KID`), `aud zuz-api:admin`,
  `sub` the Identity Center subject, roles from the SSO session. The API verifies it against the
  console's public JWKS and refuses member and agent tokens on admin routes. The console never holds
  a database URL or a member token.
- `memory` (local and preview only): the seeded store in `src/data/memory.ts`, invented data.

T-0906 binds flags, bindings and the audit log; customers (T-0907) and complaints and alerts
(T-0908) answer `UNAVAILABLE` on the API binding until their endpoints land.

## Commands

```
pnpm --filter @zuz/admin typecheck
pnpm --filter @zuz/admin test
pnpm --filter @zuz/admin dev     # needs the ADMIN_* env vars; missing ones crash on boot
```

Generate a staff signing key for a new environment (never commit it):

```
node -e "const {generateKeyPairSync}=require('crypto');const k=generateKeyPairSync('ec',{namedCurve:'P-256'});console.log(JSON.stringify(k.privateKey.export({format:'jwk'})));console.log(JSON.stringify(k.publicKey.export({format:'jwk'})))"
```

The first line is `ADMIN_API_SIGNING_KEY`; the second (plus `kid`, `alg: ES256`, `use: sig`) goes
into the API's staff JWKS.
