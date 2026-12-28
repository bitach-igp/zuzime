# apps/worker

Background work: the ledger balance proof, reconciliation, dunning, catalogue
sync and eSIM usage polling. Each workflow is a deterministic function over an activities
interface, so it is testable without a vendor. The HTTP handler starts a money body and the worker's
scheduler sweeps resume it (ADR-002); every money movement's workflow ID is its idempotency key,
and every step is keyed by it.

| Module | Card | What it does |
| --- | --- | --- |
| `ledger/balance-proof` | T-0203 | Nightly proof that every account balance equals its postings and the system sums to zero; breaks open `ops.case` rows |
| `recon/recon` | T-0204 | Partner statement vs ledger; `ops.recon_break` per mismatch, dedupe by (provider, external id, run date) |
| `billing/dunning` | T-0304 | Past-due memberships: retries, grace, pause |
| `catalogue/sync` | T-0702 | Pulls vendor packages into the catalogue with the markup policy |
| `esim/usage` | T-0710 | Usage polling and low-data / expiry notifications |
| `fx/refresh-rates` | T-0513 | Every 5 minutes, publishes the FX port's mid as the club rate for 15 minutes unless a manual rate is active (ADR-007) |
| `monitoring/` | T-0909, T-2136, T-2235 | Transaction monitoring rules v1 over the last day of `ops.transfer` and `addons.addon_order`; one `ops.case` per finding for the compliance console, behind `monitoring.rules` |

## Running it (T-0022)

`src/index.ts` boots the worker from the environment (the same keys as the API, without `PORT`; see
`apps/api/src/config.ts`), builds the API's services through `createApp` and runs every job in
`src/jobs.ts` on the plain scheduler (`src/scheduler.ts`, ADR-002) until SIGTERM. Each job runs at boot,
then once per cycle timed from the end of the last run, so a job never overlaps itself. A failed run
logs one line (job, error class and code; never a message or a payload) and runs again next cycle.

Every job has a scope (T-0028). A `market` job (load, payout and hold sweeps, auto-reload, token
events, webhook replay, eSIM fulfilment and usage, catalogue sync) reads only rows that carry its worker's market and
calls that market's providers; each market's worker runs its own. A `club` job (club rate, monitoring,
balance proof, payment request and intent expiry, P2P send completion, stale conversions) is not split
by market, so one lock spans the club. A run holds a Postgres advisory lock on `market:job` or
`club:job` (`src/lock.ts`), on a one-connection pool of its own, and a task that finds the lock held skips that run.
SIGTERM schedules nothing more and lets running jobs finish (up to 20 s; ECS kills at 30 s). Jobs keep
their own flag checks.

| Job | Module | Cycle |
| --- | --- | --- |
| `card-token-events` | `cards/token-events` | 30 s |
| `outbox-publish` | `apps/api` `transfers/outbox` (T-0687), then `notify/webhook-delivery`: due outbound webhooks, at most 20 a run and ten at a time with 3 s each, while `webhooks.outbound` is on and `PROVIDER_EVENTS=in-house`; retried on the ladder of REQ-NOT-002 (T-1826); a run takes one of each endpoint in turn, at most 5 of one while other endpoints have due ones; a delivery whose signing secret cannot be read keeps its place and is due again after 1, 5, 30 and then every 120 minutes (`deferred`, T-1992), until it ends as `exhausted` 72 hours after its message was made (T-2167) | 10 s |
| `load-sweep` | `wallet/load-workflow` | 1 min |
| `send-sweep` | `p2p/send-workflow` | 1 min |
| `payout-sweep` | `payouts/payout-workflow` | 1 min |
| `p2p-release-holds` | `p2p/release-holds` | 1 min |
| `fx-void-stale` | `fx/void-stale` | 1 min |
| `webhook-replay` | `apps/api` `webhooks/handler` (RUN-05) | 1 min |
| `auth-event-deliver` | `apps/api` `auth/auth-events` (new-device and passkey-added alerts from the durable outbox, T-1127) | 30 s |
| `fx-refresh-rates` | `fx/refresh-rates` | 5 min |
| `ach-release-holds` | `wallet/release-holds` | 5 min |
| `p2p-expire-requests` | `p2p/expire-requests` | 15 min |
| `p2p-expire-invites` | `p2p/expire-invites` (recipient invites and request links, T-1135) | 15 min |
| `join-expire-requests` | `institutions/join-expiry-job` (join requests out of time end and lose their personal data, whatever `phase1.joinPage` says; at most 5,000 a run; T-2092) | 15 min |
| `auto-reload` | `wallet/auto-reload-job` | 15 min |
| `agent-expire-intents` | `agent/expire-intents` | 15 min |
| `agent-notify-intents` | `apps/api` `intents/notices` (tells a member that assistant proposals are waiting: template `agent.intent`, push, else SMS; in quiet hours a push goes at once, while an SMS waits for the end of them, and so does everything for a member whose attempt failed; per member at most one attempt per 10 min, 10 attempts and 3 SMS per 24 h; T-1872) | 1 min |
| `notice-release` | `apps/api` `notify/gate` (sends the notices that waited for the end of quiet hours and the texts to be tried again, at most 200 a run; the queue has no market, so any worker releases any notice through its own market's `notify` binding; a log line names a notice's id, template and outcome; T-1852) | 1 min |
| `monitoring` | `monitoring/job` | 1 h |
| `card-release-holds` | `cards/release-holds` | 1 h |
| `addon-fulfil` | `addons/fulfil` (this market's paid eSIM orders end fulfilled, or failed and refunded, with one vendor purchase at most; buys only while the provider's flag is on; T-1832, T-1833) | 10 s |
| `esim-usage` | `esim/usage` | 1 h |
| `sso-marker-purge` | `institutions/sso-marker-purge` (expired SSO markers, 70 min after writing, T-1125; help message markers, 12 months after writing, T-2131) | 15 min |
| `founding-alert` | `staff/founding-alert` (mails `STAFF_ALERT_EMAIL` once per founding invite, then sets `announced_at`; unset means mark and log only; T-1503) | 1 min |
| `closure-mend` | `wallet/closure-mend-job` (the closure steps with no marker: the audit row, the Apple revoke, the erasure; backfills pre-T-1346 closures first; T-1350). It also tries again the Apple revocations that got no answer and takes the link flows left with a token, flag on or off (`apps/api` `auth/social`, T-2169) | 15 min |
| `directory-drift` | `institutions/directory-drift`, dark behind `auth.orgSso` (T-0791) | 10 min |

Nightly jobs (T-0023) run once per Israel calendar day at their wall-clock time. Each ticks every minute;
once Israel time passes its slot and `ops.job_run` has no row for today's Israel date, it runs and then
records the row. A worker that boots late runs it once, and a restart the same day does not run it
again. A failed run records nothing, so the next tick retries it. DST needs no special case: on the night
the clocks jump past the slot, the first tick after the jump runs it. Idle ticks log nothing.

| Job | Module | Israel time |
| --- | --- | --- |
| `balance-proof` | `ledger/balance-proof` | 02:30 |
| `directory-report` | `institutions/directory-drift`, the unlinked directory users counted (T-0791) | 04:00 |
| `catalogue-sync` | `catalogue/sync`, asking each market's vendors for what `config/catalogue.json` lists; recorded per market | 03:00 |

Reconciliation joins at 04:00 Israel time with the processor adapter, which brings its statement
source, ahead of REQ-LED-004's 06:00 deadline.

Not on the scheduler: the card issue workflow (started by a KYC approval). Allowance runs moved to
the API (`apps/api/src/institutions/allowance/`, T-0607), where the institution's finance staff start
them. Dunning waits on billing events. `src/jobs.test.ts` fails on a new job module that is neither in the table nor
in `JOB_EXCLUSIONS` with its reason.

## Commands

```
pnpm --filter @zuz/worker typecheck
pnpm --filter @zuz/worker test
pnpm --filter @zuz/worker start        # needs the environment above
docker build -f apps/worker/Dockerfile .  # from the repository root
```

## Monitoring rules v1 (T-0909, T-2136, T-2235)

`monitoring/rules.ts` is pure: movements in, findings out. `monitoring/job.ts` reads the last 24 hours
of the movements below (every attempt, whatever became of it), runs the rules and opens one `ops.case`
per finding.

| Read | Counted by |
| --- | --- |
| `p2p` transfers | structuring, velocity, fan-in, fan-out |
| `payout` transfers | velocity |
| `fee` transfers (a member paying an institution) | velocity |
| add-on orders of every kind | velocity |
| `allowance` transfers | no rule: they have no member sender |

Velocity counts a member's outgoing movements together, in number and in amount per currency. An order's
amount is what the member pays after credit; an order that costs nothing is left out. An order and a fee
payment have no second party, so neither counts towards a number of recipients. Structuring, fan-in and
fan-out are for sends between people. Fan-in and fan-out are listed by the console as `velocity` cases
with the rule in the payload. A case payload is ids (`transferIds`, and `orderIds` when the pattern has
orders), counts, amounts and times; a member's note never reaches it.

| Rule | Window | Fires when | Case kind, severity |
| --- | --- | --- | --- |
| structuring | 1 hour | 10 or more P2P sends, each from 80 % of the hold line (₪500 / $150) up to, not including, the line | `structuring`, high |
| velocity | 24 hours | 25 or more outgoing movements, or ₪20,000 / $6,000 out | `velocity`, medium (high when both) |
| fan-in | 24 hours | sends received from 10 or more different members | `velocity` (`rule: fan_in`), medium |
| fan-out | 24 hours | sends made to 10 or more different members | `velocity` (`rule: fan_out`), medium |

Dedupe is twofold. A finding's key is anchored on the first transfer or order of the pattern, so a re-run
over the same data opens nothing twice, and a pattern that shares a transfer or an order with a case of
the same party and rule is already covered. An undecided case (no disposition, or `in_review`) for the same
party and rule suppresses a new one until compliance records `cleared` or `escalated` in the console;
the next pattern after that opens a fresh case. Thresholds live in `THRESHOLDS`; change them there.
