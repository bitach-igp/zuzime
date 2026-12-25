# T-1175 design: store-review sign-in (scout, read-only, main at faf6384)

## 1. What actually blocks review (the real gap)
- OTP alone never signs anyone in. `verifyOtp` only mints a single-use `otps_` session (apps/api/src/auth/otp.ts:50-54). The account row and the access/refresh tokens are created only inside `PasskeyService.register` after a passkey verifies (apps/api/src/auth/passkeys.ts:97-125; createUser at :116, tokens.issue at :124). Every later sign-in is `authenticate` (:128-152) and every step-up is a passkey assertion (apps/api/src/auth/step-up.ts:41-56). Recovery (OTP) also ends in a passkey registration (recovery.ts).
- So an "OTP-only account" cannot reach onboarding or home: no tokens. The fixed OTP (`SIM_OTP_CODE`, auth.simulator.ts:23, used at :57 for any phone except the outage phone) is fine for the first leg; the second (passkey) leg is the gap.
- The review build uses the real platform authenticator: `EXPO_PUBLIC_APP_ENV=staging` takes `webAuthnAuthenticator` (apps/mobile/app/_layout.tsx:325-336; seeded personas only when `development`, :327). It sends `PublicKeyCredential.toJSON()` (apps/mobile/src/passkeys.ts:45). The simulator expects a private shape instead: `{credentialId, publicKey (SPKI), clientDataJSON, attestation = raw ES256 signature over the challenge string}` (auth.simulator.ts:99-110), authenticatorData is the string `rpId|uv|n` (:136), origin must be `https://zuz.example` or `https://app.zuz.example` (:152), rpId is `RP_ID = 'zuz.example'` (:25, :86, :116).
- Consequence: it is NOT only an rpId/origin problem. A real device returns a CBOR attestationObject and a COSE key; the simulator cannot parse them. Option (C) as phrased ("widen rpId/origins") would still fail. Making it work means parsing real WebAuthn, which is what the "live" adapter (SimpleWebAuthn, per packages/ports/src/auth.ts:1-2) is. No auth adapter exists in packages/adapters/src.
- Social sign-in is not an alternative: it only signs in an already linked identity, creates no member (apps/api/src/auth/social-flow.ts:8-9), flag `auth.social.enabled` default off.
- Prod guard today: `assertAuthNotSimulated` (apps/api/src/config.ts:579-582) is called from `assertProdSimulatorsSafe` (apps/api/src/flags/service.ts:60-64), run by apps/api/src/main.ts:47 and apps/worker/src/main.ts:68. It keys on the binding mode of port `auth` being `sim`. Staging APP_ENV is `staging` (APP_ENVS, packages/domain/src/config.ts:62).

## 2. Options evaluated

### A. Fixed simulator OTP for any phone, as is
- Files: none. Reviewer: enters any phone and 246810, then the passkey prompt; the API rejects it (shape/origin above). Dead end. Not an option on its own.
- Residual: even if passkey worked, any person who learns the code can create staging accounts (staging data only; already true).

### B. Named review phone with own fixed code, staging + simulator only
- Solves only the OTP leg, which already works. Does NOT remove the passkey leg, so alone it does not unblock review. It only adds value as a hardening step: staging could then drop the any-phone code, so the code in the review notes is not "every phone".
- Mechanism if built: decorator `ReviewCodeAuthPort` around the simulator inside `createRegistry` (apps/api/src/registry.ts, where `SimulatorHost` auth is bound, host.ts:83). The decorator's `startOtp/verifyOtp` honour one phone + one secret code; all else delegates. Config keys `REVIEW_OTP_PHONE`, `REVIEW_OTP_CODE` (Secret) in apps/api/src/config.ts.
- Guards (defence in depth, all three): (1) config `superRefine`: either key set with `APP_ENV !== 'staging'` is a boot error naming the key, never the value; (2) decorator constructor throws unless `appEnv === 'staging'` AND inner is the simulator (an `instanceof AuthSimulator` or binding `mode === 'sim'` check); it is applied ONLY around the simulator, so a future real adapter is structurally never wrapped; (3) `assertProdSimulatorsSafe` additionally throws if the review keys are present in prod config (the worker shares the same entry check).
- Tests that fail if a guard is removed: config.test.ts (prod+keys => ConfigError; staging ok), registry test (prod/staging with real-looking inner => decorator refuses to construct), service.test.ts (prod with keys => refuses), main.test.ts boot test. Each mutation-checked by deleting one guard.
- Risk: a shared static code in notes; staging only. Rotation = change a secret and redeploy.

### C. Make the simulator accept the real rpId / origins
- Rejected as stated. Pointing `RP_ID` at zuzime.com in the simulator plus origins does not make a real attestation verify (section 1), and "simulator that accepts real-origin ceremonies with fake authData" would be a verifier that signs people in on a forgeable proof: anyone could build a credential with the simulator's own `SimPasskeyDevice` for rpId zuzime.com. If that simulator ever ran in prod it is a full account takeover. T-1176 refuses it in prod today but the property must not be one config line away.
- The correct form of C is a REAL WebAuthn verifier (see Recommendation), not a looser simulator.

### D. Other
- D1. A review passkey/"device token" endpoint that mints tokens for a named account on a code (no passkey): this IS an auth bypass endpoint in the API binary. Reject: it exists in the prod image, one config key from a backdoor, and bypasses REQ-AUTH-002/006 step-up semantics.
- D2. Per-account flag/override or app-side bypass (hidden "review mode", seeded authenticator in the review bundle): app bundles are public and `EXPO_PUBLIC_*` is inlined; seeded keys derive from a public seed (auth.seeded.ts:1-5: "anyone holding the seed can sign"). Reject.
- D3. Dedicated staging auth adapter that is real WebAuthn for passkeys and simulated OTP only (the recommendation).
- D4. Submit reviewers a pre-registered account with a passkey: a passkey cannot be exported to a store reviewer's device. Reject.

## 3. Recommendation: D3 = real WebAuthn passkey leg + simulated OTP leg on staging (B optional hardening)

Idea: split the auth port into two legs and bind them independently. Passkey leg: a real verifier (SimpleWebAuthn `verifyRegistrationResponse`/`verifyAuthenticationResponse`, attestation "none") for rpId/origins from required config. OTP leg: simulator on staging, Twilio Verify later (needed for prod anyway). No bypass at all: the reviewer does the normal flow (any phone, fixed code, then creates a real passkey on their own device). The same passkey leg is needed for prod and T-0059's real-device test, so no throwaway work.

Why safest: every proof is a real signature checked against the real rpIdHash and origin; nothing in the binary signs a person in on a static secret except the simulated OTP, which T-1176 already forbids in prod.

Prod-backdoor analysis (what could go wrong, how it is prevented):
1. A hybrid port whose mode reads `real` because the passkey leg is real while the OTP leg is simulated would slip past `assertAuthNotSimulated` (config.ts:579-582 looks at one mode). Prevent: the composed port reports `sim` when EITHER leg is a simulator; test: prod + (real passkey, sim OTP) must still refuse boot.
2. RP/origin misconfiguration accepts staging passkeys in prod, or the reverse. Prevent: `AUTH_RP_ID` and `AUTH_ORIGINS` required, no default (AGENTS.md "missing configuration crashes"); config rule: in prod rpId must equal the prod value and no `android:apk-key-hash` origin other than the prod signing cert; staging uses a different rpId (see decision 1) so a staging credential's rpIdHash never verifies on prod.
3. Any switch that turns on a fixed code outside staging (option B keys): rejected in config for non-staging, decorator only wraps the simulator, and assertProdSimulatorsSafe checks it (triple guard above).
4. Env var spoofing: the guard reads APP_ENV from the validated config enum, not NODE_ENV; the Terraform envs set it (infra/terraform/envs/{staging,prod}/main.tf:71 / :68).
5. Reviewer account persisting into prod data: staging DB is separate (infra roots); not shared.

## 4. Card breakdown (each <= 400 lines; this is auth: failing test first, own review)
- T-1175a Real WebAuthn passkey adapter behind the existing AuthPort passkey methods. Files: packages/adapters/src/webauthn/{index,verify}.ts + tests, packages/ports/src/auth.contract.ts (extend the contract with a real-vector suite; keep the simulator passing the shape suite), packages/adapters/src/index.ts, package.json (pin `@simplewebauthn/server`; supply-chain check). Also must map `toJSON()` response to the port's response type: either change PasskeyRegistrationResponse/AuthenticationResponse to carry WebAuthn JSON (then the simulator and SeededPasskey/SimPasskeyDevice and the API handler/openapi schema change; likely the biggest part, may need splitting) or add a translator in the handler. Tests that fail without it: recorded real iOS and Android attestation/assertion vectors (desktop handoff captures them), wrong rpIdHash, wrong origin, counter replay, UV flag missing, challenge reuse.
- T-1175b Compose and bind: `CompositeAuthPort {otp, passkey}` with `mode` = sim if any leg is sim; config keys `PROVIDER_AUTH_PASSKEY` (`sim|webauthn`), `AUTH_RP_ID`, `AUTH_ORIGINS`; registry wiring (registry.ts ~:370-405, ProviderSummary), `assertAuthNotSimulated` unchanged semantics plus the hybrid test; staging Terraform env vars (infra/terraform/envs/staging/main.tf) and docs/setup/mobile-release.md section 8 text, review notes. Tests: config.test.ts, flags/service.test.ts (prod + hybrid refuses), main.test.ts (api and worker).
- T-1175c (optional hardening, option B) Review phone + own code on staging only, decorator and triple guard above, so the notes carry a dedicated code and staging stops accepting 246810 for every phone. Skip if owner is content with "staging is a sandbox".
- T-1175d (desktop handoff) Real-device check: create passkey on a real iPhone and Android phone against staging (also in T-0059/section 9 verify list); AASA/assetlinks for the chosen rpId.
- Dependencies: T-0059 (native passkeys in the app) and the AASA/assetlinks files must exist first; they gate T-1175a's real-device proof.

## 5. Reviewer experience (recommended path)
Open the review build, choose Create account, enter any phone (or the named review phone if 1175c) and the code from the notes, then iOS/Android shows the system "Create a passkey" sheet and the reviewer taps it; they reach onboarding then home with the phase 1 features on (money flags off; no promise of per-account features, see mobile-release.md section 8). Re-opening later: "Sign in with passkey". Changing device: "Can't use passkey?" runs OTP recovery with the same code (24 h money hold, irrelevant while money is off).

## 6. Store policy (NOT verified here; from general knowledge, check current text per mobile-release.md section 9)
- Apple App Review Guidelines (2.1, as I recall): if the app has login, provide an active demo account or demo mode and any needed access in the App Review "Sign-in required" fields/notes. Reviewers cannot receive SMS, hence a published fixed code. Whether a passkey-only flow is acceptable to the reviewer, and whether a reviewer's device/Apple ID has passkeys available, is unverified: add a short screen recording of the flow in the notes as a fallback.
- Google Play "App access" declaration: provide instructions and credentials for restricted areas. Same unverified caveat; reviewers may use emulators or devices without a screen lock, in which case passkey creation can fail. Open risk, mitigation unknown (a no-passkey path is exactly the backdoor we reject).
- Do not promise per-account features (mobile-release.md section 8 already says so).

## 7. Owner decisions needed
1. rpId for staging: `zuzime.com` (same as prod, simple AASA) vs `staging.zuzime.com` (separate rpIdHash, safer, but needs its own AASA/assetlinks and a staging associated-domains entitlement in the `review` profile). Recommend separate.
2. Accept that the notes publish one fixed OTP for staging (any-phone, 246810 today) or fund T-1175c for a dedicated review phone+code.
3. Android origin: the Play app-signing cert hash for `android:apk-key-hash:` (needs the real Play signing key) and iOS Team ID.
4. Approve adding a WebAuthn dependency (`@simplewebauthn/server`) and the contract/schema change to WebAuthn JSON (touches openapi.yaml, SDK regenerate).
5. Accept that review can fail on devices without passkey support, with a demo video as fallback; or decline the submission until a Twilio-backed OTP and real passkeys are both live (no review path then, but also no fixed code).
6. Confirm T-1175 stays blocked behind T-0059 and that no review bypass endpoint is ever acceptable.

## Owner decision (2026-12-07)
Accepted by the owner 2026-12-07 (R2): the store reviewer signs in on staging with a real WebAuthn passkey adapter plus the simulated OTP, no bypass, on a separate rpId `staging.zuzime.com`.
