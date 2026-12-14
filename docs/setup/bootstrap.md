# Production bootstrap (T-0046)

A fresh staging or production database is schema only. This one-off command creates the few rows that nothing else can
create. It only inserts what is missing, so running it twice is safe: the second run reports everything as existing and
writes nothing.

## What it does

It creates the club's **system ledger accounts**, owned by the system party, one per currency (USD and ILS):

| Kind | Read by |
|---|---|
| `fx_position` | FX, p2p send, loads, closure, card authorisation (`club_jit` cannot insert into `ledger.account`, T-0413) and settlement |
| `fee_income` | the same, plus add-on orders |
| `partner_settlement` | deposits, loads, closure, card settlement, payouts |
| `addon_payable` | add-on orders |
| `suspense` | a load to a closed member's purse, held until the payer is refunded (T-1351) |

That is every kind the code asks `systemAccount(` / `findSystemAccount(` for, ten accounts. (`suspense` is also an ops case kind.)
`payout_reserve` and `institution_master` are per institution (created with the institution), and nothing posts to
`interchange_income`, so none of those exist as a system account. A test lists the source and fails when the code starts
asking for a kind this list lacks. The idempotency key of each insert is the table's own key (`ledger.account`: owner, type,
currency), so a re-run, or two runs at once, change nothing, and of two racing runs exactly one reports an account as created.

It then reads, without writing, how many of the seven legal document kinds have a version and how many plans exist, and
prints them.

## What it will NOT do

- **Create legal documents.** The owner decided (T-0072) that legal documents get no draft state and no migration. Legal text is
  counsel's and is published only through the admin console (propose, then a second admin approves; T-0065). Nothing is seeded:
  a fresh database has no legal versions until counsel's text is published, and the bootstrap only counts them.
- **Create plans or prices.** An empty `billing.plan` is the catalogue the A13 propose/approve flow (two finance members)
  starts from.
- Write an audit entry for the ledger accounts: their log lines are the record. (Each founding code does get one audit row, below.
  `AuditService.record` serialises on a transaction-level advisory lock, which `club_app` may take; the old table lock it replaced
  is why this bullet once said otherwise.)
- Run in `development`, `test` or `preview` (use the demo seed there). It accepts `APP_ENV` `staging` or `prod` only;
  `production` is not a value the API's config allows either.

## First admins (the founding window)

The bootstrap opens the founding window (ADR-020 section 6). Pass one to three `--admin-email` addresses (distinct after
lower-casing; none, four or a duplicate is refused, naming the rule and never an address). While fewer than two admins are
active it creates an `invited` admin account for each address (display name = the part before the `@`) and prints one
`founding_invite` line each: the masked address, a single-use code and its expiry, 24 hours after the run. Only the code's hash
is stored. The addresses are sealed and blind-indexed like every PII value, so the task needs `PII_DATA_KEY` and `PII_INDEX_KEY`
(the api task definition carries them); a missing one stops the run before it connects.

1. Run it with two addresses (see "Run it").
2. Read the `founding_invite` lines from the task's log and give each person their code in person.
3. Each person opens `https://admin.<domain>/auth/enrol` (public since T-1500; owner answer 8, no VPN) within 24 hours, types
   the code and creates a passkey. Ideally they then add a security key from "My passkeys".
4. From then on staff come through the console: one admin proposes, a second approves. Nothing else is done outside it.

Good to know:
- Re-running while the window is open re-issues a lost or expired code (the earlier unused founding code of that address is revoked).
  An address that is already `active` gets an `already active` note and no code.
- The second admin's enrolment revokes every other unused founding code (T-1508), and with two admins active a run issues nothing
  (`founding window closed: add staff in the admin console`, exit 0).
- The window re-opens only if suspensions leave fewer than two active admins (the break-glass, ADR-020 section 6: whoever can run
  this task has AWS deploy access, a separate trust domain). Even then a suspended person's address, and one with an open invite or
  change, is refused (`refused: suspended or pending`, still exit 0): the bootstrap never reinstates anyone.
- Each issuance writes one `zuz_staff.founding_issued` audit row (actor: the system party, role `bootstrap`; payload: the invite id
  and expiry, never the code, its hash or the address) in the same transaction as the code, and the worker mails
  `STAFF_ALERT_EMAIL` about each new founding invite within a minute (T-1503).
- **The code passes through the task's CloudWatch log** (KMS-encrypted, readable by whoever may read that log group). That is
  acceptable (owner answer, 2026-12-13) because the code lives 24 hours, works once, is stored only as a hash, and is dead as soon
  as two admins are active. It is the only secret the bootstrap prints; nothing else logs a code. The overrides still show the
  addresses unmasked (as before), and the log prints them masked.

## Legal text: published via the console, nothing seeded

Counsel's text for each of the seven document kinds is entered through the admin console: one admin proposes, a second approves,
and only then does a version go live. The bootstrap creates no legal document and there is no draft state to park one in; the
legal line it prints is a read-only count and is expected to say `0 of 7` on a fresh database.

## Run it

Run it right after the first apply (the migrate task has run), before traffic is sent to the services. It uses the api task definition (image,
`DATABASE_URL`, `PGPASSWORD` from `db-app-password`, `APP_ENV`), so it connects as `club_app`, with a command override. The
container is named like the task family, `zuz-<env>-api-<market>`; the system accounts are not per market, run it once.

```sh
aws ecs run-task --cluster zuz-<env> --launch-type FARGATE \
  --task-definition zuz-<env>-api-il \
  --network-configuration '{"awsvpcConfiguration":{"subnets":[<private subnets>],"securityGroups":[<api security group>],"assignPublicIp":"DISABLED"}}' \
  --overrides '{"containerOverrides":[{"name":"zuz-<env>-api-il","command":["node","--experimental-strip-types","--disable-warning=ExperimentalWarning","src/bootstrap/index.ts","--admin-email","<first address>","--admin-email","<second address>"]}]}'
```

`<env>` is `staging` or `prod`. `<api security group>` is not a root output: take the security group of the api service, for example `aws ecs describe-services --cluster zuz-<env> --services zuz-<env>-api-il --query 'services[0].networkConfiguration.awsvpcConfiguration'` (subnets and security groups together), or `module.api["il"]`'s security group id in the Terraform state.

The admin addresses are command arguments, so they are visible unmasked in the task's overrides (`describe-tasks`), in the ECS console and in CloudTrail (`RunTask`). The command prints them only masked and stores them only sealed; treat an address as an ordinary work e-mail, not a secret. The codes are secret: see the founding window above.

From a checkout, `pnpm --filter @zuz/api bootstrap --admin-email <address>` (repeat the flag for a second) runs the same file (no `--` is needed; one is tolerated). The working directory is the image's `/app/apps/api`. The task terminates by itself; it does
not start a server. A Terraform one-off task definition is not part of this card.

## Verify

1. The log group `/zuz/zuz-<env>-api-il` has one `created` line per account on the first run (ten) and `done` with
   `created: 10`. The task's stop code is `EssentialContainerExited` with exit code 0.
2. Run it again: `done` with `created: 0, existing: 10`. A database bootstrapped before T-1351 gets its two `suspense` accounts on a re-run: `created: 2, existing: 8`.
3. In `psql` as `club_readonly`: `select type, currency from ledger.account where owner_party_id = '00000000-0000-7000-8000-000000000000' order by 1, 2;` shows ten rows.
4. The founding window: one `founding_invite` line per address (masked address, code, expiry) or a note (`already active`,
   `refused: suspended or pending`, `founding window closed: ...`). In `psql` as `club_readonly`: `select action, subject from audit.entry where action = 'zuz_staff.founding_issued';` shows one row per code.
5. A refused run (wrong `APP_ENV`, missing `DATABASE_URL`, `PII_DATA_KEY` or `PII_INDEX_KEY`, missing, unknown or invalid argument) exits 1 with one `failed` line. A
   database failure prints only the error class and its code (a SQLSTATE such as `28P01`, or `ECONNREFUSED`), never its
   text. Nothing prints the database URL, the password, an argument's value or the unmasked address; the only secret it prints is a founding code, on its `founding_invite` line.
