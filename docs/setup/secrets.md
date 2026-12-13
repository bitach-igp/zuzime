# Secrets (T-0056)

Terraform creates one empty container per secret under `zuz/<env>/` in Secrets Manager (CMK-encrypted). It never holds a
value: `tfvars` carry no secrets, and the RDS master password is generated and rotated by RDS. Two ways to fill a container:

- **Generated here**: `tools/secrets` creates the key material, checks it against the shape the processes accept, and loads it.
- **From a vendor dashboard**: a person pastes it with `aws secretsmanager put-secret-value --secret-id zuz/<env>/<name> --secret-string file:///dev/stdin`
  (type or pipe the value; never put it on the command line, in a file in the repo or in a chat).

## Generate and load

Prerequisite: `envs/<env>` applied, and an AWS session whose role may read and write `zuz/<env>/*` (the deploy role).

```sh
node tools/secrets/index.mjs --env staging --region eu-west-1 --dry-run     # what it would load, nothing written
node tools/secrets/index.mjs --env staging --region eu-west-1               # loads the ones with no value
node tools/secrets/index.mjs --env staging --region eu-west-1 --only staff-jwks,admin-api-signing-key --rotate
```

It prints one line per secret and nothing else: `loaded`, `kept`, `rotated`, `protected` (a PII key left alone), `would-load`, `would-rotate`, `invalid`, `no-container`, `pair-mismatch`, `pair-incomplete` or `failed`. A value
is never printed, never an argument and never logged; the AWS CLI reads it from standard input. A secret that already has a value
is kept unless `--rotate` is given. The tool never replaces `pii-data-key` or `pii-index-key` (it refuses an explicit
request and skips them under a general `--rotate`), and it treats `admin-api-signing-key` and `staff-jwks` as one key pair: it
loads, keeps or rotates both together, refuses to name only one, and stops with `pair-mismatch` when exactly one already has a
value (re-run with `--rotate` to replace both). `pair-incomplete` means the second half of the pair could not be written after the first was: the two halves disagree and a plain re-run would not notice, so re-run with `--only admin-api-signing-key,staff-jwks --rotate` before deploying. `no-container` means Terraform has not created it: apply the environment first.

## Every container

| Name | Source | Read by | Notes |
|---|---|---|---|
| `jwt-signing-key` | generated | api, jit, worker | Private ES256 JWK (kid `zuz-<env>-1`). Signs member tokens. |
| `pii-data-key`, `pii-index-key` | generated | api, jit, worker | 32 bytes each, different from each other. Seal fields and blind-index them (T-0024). |
| `staff-jwks` | generated | api, jit, worker | Public half of `admin-api-signing-key`; the API verifies staff tokens with it (ADR-013). |
| `admin-api-signing-key` | generated | admin console | Private ES256 JWK (kid `zuz-<env>-admin-1`). Generated with `staff-jwks` from one key pair: rotate the two together. |
| `db-app-password` | generated | api, worker | `club_app`. Set on the role by the migrate task (T-0044). |
| `db-jit-password`, `db-readonly-password`, `db-migrator-password` | generated | migrate task (T-0044); jit service (T-0045) | Created by T-0044. |
| `stripe-api-key`, `stripe-webhook-secret`, `stripe-plan-products` | vendor (Stripe dashboard) | api, worker | Mapped only when `provider_funding = "stripe"` (T-0041), which binds funding and billing together; load all three first, a partial set refuses boot. The key must be a test-mode one (`sk_test_`/`rk_test_`): the config refuses a live key until the production guard (T-0043). `-webhook-secret` takes the endpoint signing secret, or `new,old` during a rotation. `-plan-products` is JSON of our plan code to Stripe product id, e.g. `{"club":"prod_..."}`. |
| `twilio-account-sid`, `twilio-auth-token`, `twilio-from-sms`, `twilio-templates` | vendor (Twilio) | api, worker | Mapped only when `provider_notify_sms = "twilio"` (T-0041); SMS only, WhatsApp stays on the simulator. `-from-sms` is the sending number (E.164). `-templates` is JSON of template name to `{"en": body, "he": body}` with `{{var}}` placeholders. |
| `postmark-server-token`, `postmark-from`, `postmark-templates` | vendor (Postmark) | api, worker | Mapped only when `provider_notify_email = "postmark"` (T-0041). `-templates` is JSON of template name to `{"en": alias, "he": alias}` (Postmark template aliases). |
| (none) `ses_*`, `eum_*` | not secrets | api, worker | T-1152: `provider_notify_email = "ses"` and `provider_notify_sms = "eum-sms"` take plain tfvars values, not Secrets Manager containers, because the adapters sign with the task IAM role: `ses_region`, `ses_from`, `ses_templates` (JSON, `{"en": {subject, html, text?}, "he": {...}}`) and `eum_region`, `eum_origination_identity`, `eum_sms_templates` (JSON, `{"en": body, "he": body}`), plus the optional `ses_configuration_set` and `eum_configuration_set`. Each adapter's three required values come together or boot is refused, naming the keys. A template map over about 8 KB is refused at boot (ECS environment limit). The IAM policy is T-1153. |
| (none) `FX_PROVIDERS`, `FX_PROVIDER_MODE` | not secrets | api, worker | T-1195: plain env values, names only, no container. `FX_PROVIDERS` is a comma-separated list from `crowded-ils`, `currencycloud` (the first is the primary); `FX_PROVIDER_MODE` is `primary_fallback` (two or more names) or `exclusive` (exactly one). Both unset is the single provider. They take effect only while the flag `fx.secondProvider` is on, which the process reads once at boot. A half-set, unknown, duplicate or mismatched value refuses boot, naming the key and never the value. Real adapter credentials will be secrets in the card that adds the adapter. |
| `expo-access-token`, `expo-templates` | vendor (Expo) | api, worker | Mapped only when `provider_notify_push = "expo"` (T-0041). `-templates` is JSON of template name to `{"title": {"en","he"}, "body": {"en","he"}}`. |
| `provider-webhook-secrets` | vendor | api | Other providers' endpoint secrets. |
| `airalo-base-url`, `airalo-client-id`, `airalo-client-secret` | vendor (Airalo partner portal) | api, worker | Mapped only when `provider_esim = "airalo"` (T-0042); load all three first, a partial set refuses boot. Sandbox host in staging. |
| `cover-genius-base-url`, `-partner-code`, `-api-key`, `-api-secret`, `-products`, `-licensed-entity`, `-commission-disclosure` | vendor (XCover) and compliance | api, worker | Mapped only when `provider_insurance = "cover-genius"` (T-0042). `-products` is JSON of product code to `{policyType, commissionBps}`; the last two are the compliance-approved wording (the commission one must mention the commission). |
| `workos-client-id`, `workos-api-key`, `workos-webhook-secret` | vendor (WorkOS) | api, worker | Mapped only when `provider_org_idp = "workos"` (T-0042). |
| `workos-org-directories` | owner or ops (WorkOS dashboard) | api, worker | Env key `ORG_SSO_DIRECTORIES` (T-1118; the container and the mapping are wired in `envs/{staging,prod}` by T-1142, inside the `workos` set, so they apply when `provider_org_idp = "workos"`; the container is created empty and a human fills it, and a task cannot start with `provider_org_idp = "workos"` until it holds a value, `{}` being the empty directory set). JSON of our institution id to `{"workosOrganizationId": "org_...", "directoryId": "directory_...", "scimBearer": "..."}` (`directoryId` may be left out until SCIM is connected; the bearer is at least 16 printable characters). The bearer is a secret, so the whole value goes in the store and never in a repo file. The API and the worker read the SAME value; the process refuses to boot when two institutions claim one directory id or one organisation id (the message names the institutions, never a value), or when it is set while `provider_org_idp` is not `workos`. Unset, no institution has a directory. The alert mailbox is the plain env key `STAFF_ALERT_EMAIL`: one address for the pilot, not a secret; Terraform passes it to the API and the worker from the variable `staff_alert_email` (default null: not set) in `envs/{staging,prod}` (T-1142). |
| `apple-client-id`, `apple-team-id`, `apple-key-id`, `apple-private-key`, `google-client-id`, `google-client-secret` | vendor (Apple Developer, Google Cloud) | api, worker | Mapped only when `provider_federated_idp = "oidc"` (T-0042). Apple and Google come together: `auth.social.enabled` is both or neither. `apple-private-key` is the `.p8` PEM. |
| `temporal-client-cert`, `temporal-client-key` | vendor (Temporal Cloud) | all services | Needed only once ADR-002 turns Temporal on; see decision D1 in `docs/ops/deploy-readiness.md`. |

## Webhook ingress

The webhook listener is off until `webhook_provider_cidrs` lists the provider's published egress ranges (`infra/terraform/envs/<env>/variables.tf`).
Take the ranges from the provider's own published list at the time you apply, put the source and the date in the pull request, and
re-check them at every webhook-secret rotation. An empty list keeps the listener closed.

## Rotation

| Secret | Procedure |
|---|---|
| Database passwords | `--rotate` the four `db-*` secrets, then run the migrate task (T-0044): it sets the new passwords on the roles. Restart the services (a deploy does it) so they pick the new `db-app-password` up. |
| `jwt-signing-key` | The API holds one signing key (`apps/api/src/auth/tokens.ts`): tokens signed with the old key stop verifying the moment the new key is live. Access tokens last 10 minutes and the app refreshes on a 401, so members do not sign in again, but rotate off-peak and expect a burst of refreshes. A two-key overlap is a future card. |
| `admin-api-signing-key` and `staff-jwks` | The tool rotates the pair as one (`--only staff-jwks,admin-api-signing-key --rotate`). The key id stays `zuz-<env>-admin-1`, so deploy the API and the console in the same release: until both run, staff tokens fail to verify. |
| `pii-data-key`, `pii-index-key` | The tool refuses to rotate them. Sealed columns and blind indexes were written with the old keys; a rotation needs a re-seal job that reads with the old key and writes with the new one. That job is not built: open a card when the first rotation is due. |
| Vendor secrets | Rotate in the vendor dashboard. Stripe and other webhook secrets allow two values during the overlap (the config takes `old,new` comma-separated), so deliveries keep verifying while the vendor switches. |

If a secret may have been exposed, treat it as RUN-07 (data incident): rotate it first, then work out how it leaked.
