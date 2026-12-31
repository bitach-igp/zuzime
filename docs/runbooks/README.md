# Runbooks

Security evidence lives beside these: [pentest scope and rules](../security/pentest/README.md) and the
[SOC 2 evidence index](../security/soc2/README.md), both indexed in [../security/README.md](../security/README.md).

One file per alert that pages, in the format of Tab 3 §11 of the live spec. The alert's definition
(infra/terraform, the observability stack) links the runbook by its RUN number; nobody should need
to search for one at 03:00.

| RUN | Trigger (alert) | First five minutes | Resolution path | Member message |
|---|---|---|---|---|
| [RUN-01 Provider outage](RUN-01-provider-outage.md) | Contract-check or error-rate alert on a port | Confirm on the provider status page; flip the capability to `degraded` with banner copy; pause dependent workflows | Retry queue drains on recovery; reconcile; post-incident note | "Card top-ups are delayed. Your money is safe." |
| [RUN-02 JIT latency or decline spike](RUN-02-jit-latency.md) | JIT p99 over 300 ms for 5 minutes, or error rate over 1% | Check replica lag and DB CPU; scale the jit service; confirm the processor stand-in is active | Root cause; load-test the fix | Push to affected members only |
| [RUN-03 Reconciliation break](RUN-03-reconciliation-break.md) | Break over $50 or aged over 24 h | Freeze the payout queue for affected accounts; pull the processor record | Correcting journal (two-person) or provider dispute | None unless a member's balance changed |
| [RUN-04 Card compromise](RUN-04-card-compromise.md) | Fraud alert or member report | Freeze card and tokens; block MCC or country if a pattern is found | Reissue; dispute per Reg E timelines | "We froze your card to protect you…" |
| [RUN-05 Webhook backlog](RUN-05-webhook-backlog.md) | Lag over 5 minutes | Check ingress 5xx and worker health; scale workers | Replay from `ops.inbound_event`; verify dedupe | — |
| [RUN-06 Agent abuse](RUN-06-agent-abuse.md) | MCP rate-limit storm or intent-reject spike | Revoke the client's grants; flip `mcp.write.enabled` off if widespread | Block the client ID metadata URL; review the audit | Email affected users listing the grants revoked |
| [RUN-07 Data incident](RUN-07-data-incident.md) | Security alert, secrets exposure | Rotate the affected secrets; isolate; preserve logs | Counsel within 24 h; regulators and the bank per contract; Israeli PPA notice rules | Template approved by counsel |
| [RUN-08 Restore from backup](RUN-08-restore-from-backup.md) | DR declared | Stop writes (maintenance flag); restore PITR to a new instance | Ledger first, then reconcile, then re-enable flags in order | Status page |
| [RUN-09 US banking provider](RUN-09-us-banking-provider.md) | Port error or contract alert on `InstitutionBankingPort`, webhook signature failures, an ACH return, a collection paid twice | Flip `institutions.usBanking` to `degraded`; never re-send an ACH under a new key | Wait for recovery, rotate and replay, re-read from the provider, work breaks as RUN-03 | "Our US banking partner is having trouble. Payments already made are safe." |
| [RUN-10 Staff removal](RUN-10-staff-removal.md) | A signed WorkOS removal refused with `unknown_org` or `scim_unauthorized`; a drift guard refusal in two consecutive 24-hour windows; an abandoned drift removal (tickets: a first-day guard refusal, a removal later than 15 minutes) | Read `staff.deprovision_refused` / `staff.drift_refused` / `staff.drift_finish_abandoned` and the audit rows; compare the WorkOS organisation and directory with `orgIdp.orgs`; never edit `org.*`, `ops.workflow_marker` or any ledger row by hand | Fix the configuration (T-1118), let the sweep remove, or re-drive an abandoned removal with `DirectoryDrift.redrive` (audited; revokes pre-removal and institution-role sessions; no deployed entry point yet, the engineering lead runs it) | None, unless an institution admin must confirm a departure |
| [RUN-11 Staff SSO link](RUN-11-staff-sso-link.md) | A staff SSO link written, or a staff invite accepted through institution SSO (any occurrence pages during the pilot) | Confirm with the institution's admin that the person expected to link; if not, unlink the identity and close the account's sessions | Find how it was reached (a fixated IdP session, a leaked invite), review the audit, rotate what leaked | Email the staff member whose account was linked |
| [RUN-12 Load credit refused](RUN-12-load-credit-refused.md) | An open `load_credit_refused` case, or `transfer-stuck-submitted-{market}` for a card load whose vendor credit answers `pending` | Read the case `reasonCode` and `attempt`; check the credit markers (a vendor-answered refusal reads `refused`; account and validation codes leave none); never re-send or post a journal by hand | Fix the cause per `reasonCode` (member funding account, account status, funding source), then decide the case; the next sweep credits with key `{workflowId}:credit:{n+1}` and posts one journal | "Your top-up is taking longer than usual to reach your wallet. We are looking into it." |
| [RUN-13 Security alert undelivered](RUN-13-security-alert-undelivered.md) | `auth.alert_undelivered`: a new-device or passkey-added alert given up after 8 tries or left the 7-day window unsent (a ticket) | List the stopped events by party id; `gave_up` means the push provider, `expired` means the worker (check job-stale); do NOT degrade the notify binding | Check each sign-in against the member's sessions; reach the member by email or SMS when it is not clearly theirs; revoke sessions and go to RUN-07 if they do not recognise it | "A new device signed in to your Zuz account… If it was not you, tell us now." |
| [RUN-14 Zuz staff access](RUN-14-zuz-staff-access.md) | A page (alarm "Zuz staff sign-in failures") and a mail to `STAFF_ALERT_EMAIL` for five failed Zuz staff sign-ins (`zuz_staff.sign_in_failures`); a new staff member, a lost passkey or an offboarding; fewer than two active admins | Ask the person; check the WAF rule `admin-auth-rate-limit`; suspend on `/team` when the person is not the one trying; for a missing second admin, the bootstrap's founding window | Two-person changes on `/team` (invite 72 h, re-enrolment 24 h, removal after suspension); break-glass by whoever has deploy access | In person only, never the code by e-mail |
| [RUN-15 Mobile release halt](RUN-15-mobile-release-halt.md) | A serious problem in a released mobile build, declared in `#incidents` by a person (no alarm pages it) | Halt the staged rollout in the Play Console; pause the phased release or remove from sale in App Store Connect; switch the affected surface off with `proposeFlagFlip` and incident copy (two admins) | Fix on `main`; submit the `review` build first, then the `production` build for its own review; release by hand; flags back on only when the fixed build works | "We paused part of Zuz. We are fixing a problem in the latest update." (banner), email to members who must update |
| [RUN-16 Sign-in code ceiling refused](RUN-16-otp-ceiling-refused.md) | `auth.otp_ceiling_refused` rises: starts the one-time-code leg's hourly ceiling refuses (read, not paged; a burst may page through the ALB 5xx alarm, RUN-05) | Read the metric for 24 hours; look for a spike that may be SMS pumping; check `AUTH_OTP_ALLOWED_PREFIXES`, the country rule set and the spend limit; check the sign-in error rate | Real demand: a card that sets a higher `AUTH_OTP_HOURLY_CEILING`; a bulk send: keep the ceiling, the account's country rule set and spend limit are the controls | "This is unavailable right now. Our team is on it." (the app's own line) |
| [RUN-17 Closure refund paid by hand](RUN-17-refund-by-hand.md) | An open `closure_refund_by_hand` case in the ops queue (no alarm pages it) | Open the case and its refund; check the refund at the funding provider before any payment; pay nothing while a proposal waits | Find the member's own account with them through support, pay at the bank, one finance member proposes and another approves | "We will pay your refund to a bank account in your name." |
| [RUN-18 Stuck phone number](RUN-18-stuck-phone-number.md) | A report that a per-diem will not open after its number was released (no alarm pages it) | Read both enrolments' audit records; ask the institution not to retry; no write at the provider | Pass every stop check (the institution's confirmation, the read-only query, the open cases, no account at Crowded), release from the previous holder, then ask Crowded to free the number; never PATCH the contact; the read-only SQL check | "We could not open your per-diem with this phone number yet. We are working on it and will tell you when to try again." |
| [RUN-19 First non-profit](RUN-19-first-non-profit.md) | The first non-profit is ready to be set up on US banking and per-diems, in staging and then in production (no alarm pages it) | Name the driver and the second admin; check that the cards of the step are deployed, that the flags of the later steps are off and that no case that stops a step is open | One step at a time, in order: `institutions.usBanking`, `wallet.perDiem`, `phase1.joinPage`, `institutions.perDiemFunding`; go back in the reverse order, two admins, with `institutions.usBankingRecon` left on | "Your account is not available in the app right now. We are working on it." (only if a flag goes off after an account is open) |

## Alerts that page

From Tab 3 §9. Each names its runbook.

| Alert | Threshold | RUN |
|---|---|---|
| JIT latency | p99 over 300 ms for 5 minutes | RUN-02 |
| JIT errors | error rate over 1% | RUN-02 |
| Webhook lag | over 5 minutes | RUN-05 |
| Reconciliation break | over $50, or aged over 24 h | RUN-03 |
| Workflow failure | any failure in a money namespace | RUN-01 (provider) or RUN-03 (books) |
| RDS CPU | over 80% for 15 minutes | RUN-02 |
| Certificate expiry | within 14 days | RUN-07 (rotate before it bites) |
| Port contract check | nightly suite red against the sandbox or live adapter | RUN-01 |
| US banking provider | `InstitutionBankingPort` error rate over 5% for 5 minutes; webhook signature failures; US reconciliation unfinished at 06:00 IL | RUN-09 |
| Staff removal refused | one or more `staff.deprovision_refused` with reason `unknown_org` or `scim_unauthorized` in 5 minutes | RUN-10 |
| Staff drift guard standing | `staff.drift_refused` with reason `guard_half` in each of two consecutive 24-hour periods (CloudWatch's trailing windows, not calendar days) | RUN-10 |
| Staff removal abandoned | one or more `staff.drift_finish_abandoned` in 5 minutes | RUN-10 |
| Staff SSO link written | one or more `staff.sso_link_written` in 5 minutes | RUN-11 |
| Staff SSO invite accepted | one or more `staff.sso_invite_accepted` in 5 minutes | RUN-11 |
| Zuz staff sign-in failures | one or more `zuz_staff.sign_in_failures` in 5 minutes (five failed passkey sign-ins in a row on one staff account) | RUN-14 |

Each row is an alarm in `infra/terraform/modules/alarms` whose description names the alert and its RUN
(`apps/api/src/alarms-contract.test.ts` and `infra/terraform/tests/alarms.tftest.hcl` fail when a row has
none). Pages go to the SNS topic `<env>-pages`, whose one subscription is the pager endpoint variable (it pages only once confirmed: `docs/setup/deploy.md`, "Confirm the pager subscription");
a failed backup job also pages; budget notices and non-money job failures go to `<env>-tickets`.

## Read, not paged

These metrics are read when someone looks; no alarm of their own pages them, so they are not in the table above. An alarm for one of them is a separate infra card.

| Metric | When to look | RUN |
|---|---|---|
| `auth.otp_ceiling_refused` | A rise in sign-up or recovery errors, a count of sign-in code starts the hourly ceiling refused, or a spike of starts that may be SMS pumping | RUN-16 |

No alarm pages `auth.otp_ceiling_refused` by itself; a burst of refusals answers 503 and can trip the ALB 5xx alarm, which pages under RUN-05.

## Mailed alerts (no alarm)

These reach `STAFF_ALERT_EMAIL` as a mail and an audit row, not as a CloudWatch alarm, so they are not in the table above. Their runbook is RUN-14. (The fifth failed staff sign-in also mails, but it pages through the alarm "Zuz staff sign-in failures" above.)

| Mail | When | RUN |
|---|---|---|
| Zuz staff suspended (`zuz_staff.suspended`) | any suspension | RUN-14 |
| Founding code issued (`zuz_staff.founding_issued`) | each code the bootstrap issues; the worker log line `founding_alert_undelivered` means the mail did not go | RUN-14 |

## On-call

- One primary and one secondary, weekly, handed over on Monday at 10:00 Asia/Jerusalem with a note in
  `#incidents` naming open cases and anything degraded.
- Severities: SEV1 money wrong or cards down for many members; SEV2 one capability degraded or a
  member's balance wrong; SEV3 everything else that pages.
- The first message in `#incidents` names the RUN, the scope (market, members, provider) and who is
  driving. The bank contact is told for any SEV1 or SEV2 that touches funds or cards.
- Post-incident note within 2 business days, linked from the case in the console.
- Dry run: each runbook is walked through once a quarter against staging; the `Last tested` line in
  the file records the date.

## Rules that hold in every runbook

- Stabilise with reversible steps only: freeze, flip a flag to degraded, pause a workflow.
- Money corrections are reversing journals with two-person approval (`ledger_correction` in the
  approvals service). Nobody edits `ledger.*` rows; the role cannot.
- Re-enable flags in the order Tab 1 of the live spec lists: contract, sandbox, contract suite,
  certification, disclosures, internal cohort, pilot, everyone.
- Never paste a PAN, a token, an OTP or a member's personal data into a runbook or the incident channel.
