# RUN-16 Sign-in code ceiling refused
Owner: on-call engineer, with the security lead when the rise looks like a bulk send · Severity: SEV3 (read, not paged); SEV2 when members cannot sign up or recover their access · Last tested: never
Alert: none is dedicated to it. The metric `auth.otp_ceiling_refused` (a Count with no dimension) is read, not paged; an alarm for it is a separate infra card. It is listed under "Read, not paged" in `docs/runbooks/README.md`. A burst can still page through the ALB 5xx alarm (see "How to read it"), which names RUN-05.
Related: REQ-AUTH-001, T-1692, T-1700; settings `AUTH_OTP_HOURLY_CEILING`, `AUTH_OTP_ALLOWED_PREFIXES`, `AUTH_OTP_PHONE_DAILY_CAP`, `PROVIDER_AUTH_OTP`; `docs/setup/notify-aws.md` ("Sign-in codes"); flag `auth.passkey.primary` (a member who signs in with a passkey uses no code); RUN-01 when the SMS vendor is the problem

## What a refusal means
- The one-time-code leg of the `auth` port counts the codes it sent in the last hour. When a start would pass `AUTH_OTP_HOURLY_CEILING` (default 200, a whole number from 1 to 100000), the leg refuses it and adds one to `auth.otp_ceiling_refused`. The refusal happens before any SMS is sent: the leg stores the challenge (a keyed hash of the code, never the code) to count it, then removes it when it refuses, and sends nothing, so no member is charged for it.
- The member's start answers `PROVIDER_UNAVAILABLE` (503). The refused start does not count toward that phone's three starts in ten minutes, so the member can try again as soon as the hour has room.
- A code is used for sign-up and for recovery of access. A member who signs in with a passkey does not use one.
- Only a ceiling refusal adds to the metric: not a send, a failed send, the phone's daily cap (`AUTH_OTP_PHONE_DAILY_CAP`, which answers as a rate limit) or an unsupported destination.
- A few refusals at a busy hour is the ceiling doing its job. A steady rise is either real demand above the ceiling or a bulk send of codes (SMS pumping) that the ceiling is holding back.

## How to read it
- The API emits the metric as a CloudWatch metric line in the `Zuz` namespace (`packages/domain/src/metrics.ts`, `contracts/runtime-config/metrics.json`). Read it in the CloudWatch metrics console: namespace `Zuz`, metric `auth.otp_ceiling_refused`, statistic Sum, period 5 minutes.
- A refused start answers 503, so a burst of refusals shows in the "ALB target 5xx" widget of the infrastructure dashboard. Ten or more 5xx from the api targets in 5 minutes trip the alarm `<env>-alb-5xx-api-<market>` (`infra/terraform/modules/alarms/main.tf`), which pages under RUN-05, not this runbook: open RUN-05 for the page, and use this runbook to tell whether the 5xx are ceiling refusals (this metric moves with them) or another fault (it does not). No widget and no alarm is dedicated to this metric.
- The ALB access log shows the start and verify calls as the paths `/auth/otp` and `/auth/otp/verify` (`contracts/openapi.yaml`).

## First five minutes
1. Read the metric for the last 24 hours. A one-off count is noise. A rise that holds for several periods, or a count at the start of an hour that keeps growing, is the signal.
2. Look for a spike that may be SMS pumping: many starts for many different numbers in a short time, with almost no matching code verifications. Compare the ALB access-log counts of `/auth/otp` (starts) and `/auth/otp/verify` (verifications). Never copy a phone number or a code into a ticket or `#incidents`.
3. Check the allowed-prefix setting `AUTH_OTP_ALLOWED_PREFIXES` (default `+972,+1`) and the protect configuration's country rule set in the AWS account (`docs/setup/notify-aws.md`: the rule set is the first line of defence, the prefix list the second, and `+1` covers many countries). Read them; if a country the product does not serve is receiving codes, the rule set is the control that decides it.
4. Check the account's monthly text message spend limit (`MonthlySpendLimit`) and the SMS spend so far this month in the End User Messaging console.
5. Check the sign-in error rate: the "ALB target 5xx" widget, and whether members are reaching support about codes that do not arrive. If members are blocked and the traffic looks real, go to the resolution path. If it looks like a bulk send, do not raise the ceiling.
6. If the count is large, tell `#incidents`: RUN-16, the size of the rise, who is reading it.

## Resolution path
- How the settings reach the API: `AUTH_OTP_HOURLY_CEILING` (default 200, a whole number from 1 to 100000), `AUTH_OTP_ALLOWED_PREFIXES` and `AUTH_OTP_PHONE_DAILY_CAP` are read from the API process's environment (`apps/api/src/config.ts`). The Terraform environments (`infra/terraform/envs/*/main.tf`, `common_env`) pass none of them, so the defaults apply, and a value is not set by hand on a running service. Changing one is a reviewed Terraform change applied by the owner, written as a card; until such a card exists, no setting is wired to change, and this runbook's steps are the reading and the account-side controls below.
- Real demand (a launch, a campaign, a store feature): ask for a card that passes a higher `AUTH_OTP_HOURLY_CEILING` to the API environment, sized to what the SMS budget can carry (the spend limit in step 4 is the money bound). Members are refused until it is applied; the ceiling reopens by itself as the hour rolls over.
- A bulk send: leave the ceiling as it is, since it is what holds the cost. The protect configuration's country rule set and the account's monthly text message spend limit (`MonthlySpendLimit`) are set in the AWS account (`docs/setup/notify-aws.md`), by the account's owner. Do not remove a country from `AUTH_OTP_ALLOWED_PREFIXES` to stop a send: members in a removed country cannot sign up or recover access. Failed sends count against the hourly ceiling and the daily cap, so a bulk send fills both.
- The SMS vendor is slow or failing (sends fail, not refusals): RUN-01; flip the capability to `degraded` there.
- Nothing in this runbook changes a flag, a ledger row or a member's account.
- Money: no member money is involved. An SMS cost above the spend limit is a finance matter for the account, not a ledger correction.

## Member message
The app shows its own line for a refused start: "This is unavailable right now. Our team is on it." (Hebrew mirrored in `apps/mobile/src/i18n.ts`, key `common.error.unavailable`). It names no limit and no country. A member who writes to support: "We could not send you a code right now. Please try again in a few minutes." · Channel: none for the rise itself; a banner only if sign-up is blocked for more than an hour (RUN-01 incident copy).

## Verify it is over
- `auth.otp_ceiling_refused` is back to zero or to isolated single counts for 60 minutes.
- The sign-in error rate (the "ALB target 5xx" widget) is back to its usual level.
- A start on a test number sends one SMS and the code verifies once.
- If a setting or an account control changed: it is recorded in the incident note, with the reason and the date it should be looked at again.
- Post-incident note within 2 business days when members were blocked.
