# apps/admin

Next.js back office (passkey sign-in; no VPN), areas A01-A08.

## Access (T-0116, REQ-AUTH-009)

`proxy.ts` runs in front of every request. There is no VPN and no IP gate (T-1499, owner answer 8): the console is protected
by the passkey sign-in, step-up and (from T-1500) the WAF. The only session is the staff passkey session (T-1490, ADR-020): the
`__Host-zuz_admin_staff` cookie (plain `zuz_admin_staff` on a local console)'s secret, which the API resolves on every gated request. Staff sign in with a Zuz staff passkey in every
environment but a local console, where the development sign-in page also lists the seeded persona passkeys (T-1491, T-1489). A request
with no cookie, or one the API no longer resolves, is sent to `/auth/sign-in` with the reason (`no_session` or `expired`); only the
sign-in, enrol and sign-out routes are exempt. The pure gate is `src/auth/proxy.ts`. All config is required at boot (`src/config.ts`);
there is no identity provider and no setting for one (T-1492), and a stale key for one, like a stale `ADMIN_VPN_CIDRS`, is ignored. With
`ADMIN_DATA=memory` there is no API to hold a session, so no sign-in is possible there.

The browser's address (`browserIpFrom`, `src/auth/client-ip.ts`) is the last `x-forwarded-for` entry, the one the console's own load balancer appended; earlier entries are
client-supplied and never count, and `x-real-ip` is not read. It is used only to forward to the API (T-1490); the WAF and the API's limiters are what count it.

## Staff access runbook (T-1498)

Adding a staff member, replacing a lost passkey, offboarding, five failed sign-ins and the break-glass founding window (fewer than two active admins) are in [docs/runbooks/RUN-14-zuz-staff-access.md](../../docs/runbooks/RUN-14-zuz-staff-access.md). The screens it uses are A14 Team (`/team`) and My passkeys (`/account/passkeys`).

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
  `sub` the staff id, roles from the passkey session. The API verifies it against the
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
