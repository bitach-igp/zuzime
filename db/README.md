# db

Forward-only Postgres migrations managed by [Atlas](https://atlasgo.io), one directory per schema,
plus the roles every environment needs. Rules come from the constitution (art. 3, 6, 9) and the
`club-ddl` skill in `.claude/skills/club-ddl`.

| Path | What |
|---|---|
| `roles.sql` | `club_migrator`, `club_app`, `club_jit`, `club_readonly`. Run once as a superuser before the first migration. |
| `atlas.hcl` | Atlas envs `local`, `preview`, `staging`, `prod`; one instance per schema via `for_each` (settings and lint policy only; apply goes through `migrate.mjs`). |
| `migrate.mjs` | Applies every schema in dependency order with the per-schema baseline (`--allow-dirty` after the first). `--docker` uses the Atlas image, pinned to the version `tools/migrate/Dockerfile` uses. Tests: `node --test db/`. |
| `migrations/<schema>/NNNN_slug.sql` | Versioned migrations. `ledger/0001_init.sql` is the money core. |
| `lint.mjs` | Migration lint: the house rules R1–R8 plus Squawk for destructive and locking changes (CI step `pnpm db:lint`). Tests: `node --test db/`. |

## Workflow

```
export ATLAS_URL='postgres://club_migrator:…@localhost:5432/club?sslmode=disable'
psql "$ATLAS_URL" -f db/roles.sql                     # once per database, as a superuser
atlas migrate hash  --dir file://db/migrations/ledger  # after adding a file
node db/migrate.mjs --url "$ATLAS_URL"                 # applies every schema in dependency order
node db/migrate.mjs --url "$ATLAS_URL" --dry-run       # shows what each schema would apply
node db/lint.mjs                                       # house rules (bigint money, timestamptz, grants…) + Squawk
```

Why a runner and not `atlas migrate apply --env local`: Atlas runs `for_each` envs in alphabetical
order, so `addons` ran before `ledger` and failed on the missing schema. The schemas also share one
database, and Atlas refuses a "dirty" database the first time it sees a directory, so every schema
after `ledger` is applied with `--allow-dirty`. `--docker` runs `arigaio/atlas` with the repo mounted
for machines without an Atlas binary.

## Proven on Postgres 16 in CI (T-0091)

Every pull request runs the `postgres` job in `.github/workflows/ci.yml` (`postgres 16 · roles · migrate twice`): a
`postgres:16` service container, `db/roles.sql` with `psql -v ON_ERROR_STOP=1`, `node db/migrate.mjs --url "$TEST_PG_URL"`,
the same again (it fails unless every schema reports "No migration files to execute"), and `atlas migrate validate` for
each directory in `SCHEMA_ORDER` (a hand-edited `atlas.sum` fails there). The Atlas binary is the version pinned by
`ARG ATLAS_IMAGE` in `tools/migrate/Dockerfile` (also `ATLAS_IMAGE` in `migrate.mjs`, held equal by `migrate.test.mjs`),
downloaded from Ariga's release site and checked against its SHA-256. A migration therefore no longer needs a desktop
handoff to prove that it applies; one is still needed for behaviour the job does not exercise (the per-migration probes
of the old handoff results that T-0077 has not yet ported; T-0099 ported the ledger, billing and addons ones). To move Atlas, change the Dockerfile's `ARG` (tag and the index `@sha256` digest of that tag) and its `sha256sum -c` line, `ATLAS_IMAGE`, and `ATLAS_VERSION` plus `ATLAS_SHA256` in `ci.yml` together (the checksum is Ariga's published `.sha256` of `atlas-linux-amd64-v<version>`, which must equal the `/atlas` of the image's linux/amd64 manifest; `release.test.mjs` holds the copies equal).

## Integration suite on a real Postgres (T-0092)

After the second apply the same job runs `db/it/*.test.mjs` (`pnpm db:it`, node:test and `pg`) and the API's
`*.pg.test.ts` suites, both with `TEST_PG_URL` set; each is followed by a guard step that fails the job when the run
passed nothing or skipped anything.

- `grants.test.mjs`: connected as `club_app`, `club_jit` and `club_readonly`, `UPDATE`, `DELETE` and `TRUNCATE` on every
  `ledger.*` table answer 42501; `role_table_grants` and the column grants list none of them for any role but the table
  owner; no table, sequence, schema, type or database privilege is granted to `PUBLIC`. No function, trigger functions included, is
  executable by `PUBLIC` (T-1205: `pg_default_acl` revokes it for `club_migrator` and for the migrating role, and a probe function created
  in a rolled-back transaction proves it); the only function grant is `org.balance_band(bigint)` to `club_app`, a role with USAGE on `org`
  but no grant is refused by the function itself, and the ledger balance trigger and the workflow-marker guard still fire as `club_app`.
- `constraints.test.mjs`: every constraint a migration added `NOT VALID` (read from `db/migrations/**/*.sql`, so a new one
  is covered without editing the test) exists and refuses a violating row (23514 or 23503, naming it). One a later
  migration dropped is reported by name as a diagnostic.
- `races.test.mjs`: two real connections insert one `ledger.journal.idempotency_key` and one `ops.transfer.idempotency_key`
  (exactly one commits, the other gets 23505, no posting is left behind), and race debits of one wallet through the
  `postNoOverdraft` lock protocol, with a no-lock control that does overdraw.

To run it locally, apply `db/roles.sql` and every migration to a Postgres 16 and set `TEST_PG_URL` to a superuser URL;
`TEST_PG_URL_APP`, `_JIT` and `_READONLY` name logins for the three roles (CI sets throwaway passwords and builds them;
without them the suites use `SET ROLE` on the superuser connection, which makes the same privilege checks). Without
`TEST_PG_URL` the suites skip with a message, so `pnpm test` stays green on a laptop; CI sets `DB_IT_REQUIRED=1`, which turns
that skip into a failure. The suites serialise through a database advisory lock, and each test works in rows of its own.
A failing grant test is a new card (a migration fix), not an edit to the test.

## Handoff probes as regression tests (T-0099)

`db/it/probes.test.mjs` turns the `psql -c` probes of 18 `handoff/done` results (ledger, billing and addons migrations: T-0064, T-0065,
T-0207, T-0306, T-0310, T-0313, T-0558, T-0659, T-0687, T-0768, T-0787, T-0928, T-0930, T-0932, T-1104, T-1105, T-1109, T-1135) into
`node:test` cases, each titled with its source handoff. T-0077 reuses the runner, unchanged, for 12 identity and org results (below).

- `db/it/probes/<handoff name>.sql`: statements only, one file per handoff. Comment directives drive the runner: `-- case: <title>`
  (one transaction, rolled back, so cases share no rows), `-- role: club_app` (`SET LOCAL ROLE`; `superuser` is the default),
  `-- expect: ok [N]`, `-- expect: error <SQLSTATE> [constraint=<name>] [message=<text>]`, `-- expect: rows [["a","b"]]` (text columns).
  A failing statement runs in a savepoint, so a case goes on past a deliberate failure, as each handoff `-c` ran alone.
- Probes that need two live sessions (a lock wait, a unique-index conflict, `SKIP LOCKED`, a REPEATABLE READ snapshot, a sweep racing a
  claim) are written in the test file and wait on `pg_stat_activity` instead of the handoffs' sleeps. They commit rows with fresh
  UUIDv7 ids and random phone and token bytes, and leave them.
- Not ported: migration counts and "no pending", `atlas migrate hash`, lint, Docker, and the vitest runs the handoffs also did
  (`jit.pg.test.ts`, `memberships.pg.test.ts` drive the app and run in the same CI job). The superseded first T-0768 result is not ported.
- A probe whose handoff expectation no longer holds is not edited quietly: the case asserts today's outcome, a comment names the
  migration that changed it, and the PR reports it (T-0768: `delete` on `ops.workflow_marker` is now refused by the trigger of
  `ledger/0034`, not by a missing grant).

## Identity and org handoff probes (T-0077)

The same runner and fixture format, one SQL fixture per source handoff in `db/it/probes/`, for the org results T-0632, T-0636, T-0643,
T-0650, T-0652, T-0653 and the identity results T-0682, T-0694, T-1101, T-1103, T-1110, T-1137. Where a handoff statement had no `where`
(T-0636 step 9, T-0682 steps 15 and 16, the updates and deletes of T-1110 and T-1137) it is scoped to the case's own rows, so the case never reads or deletes a table's other rows.

- Not ported, because they need a second live session and the card says the runner stays as it is: the advisory-lock races of T-1101
  (steps 22 to 26), T-1103 (30 to 33), T-1110 (24 to 29) and T-1137 (29 to 34). The two-session tests of `probes.test.mjs` are the place for
  them; that is a follow-up card (the runner file is not on this card's list).
- Not ported: T-1137 steps 35 to 47 (0012 applied over existing data in a second database, `club_old`; the probe needs a second database
  and the apply of one migration file, not a rolled-back statement), and the migration-count, re-apply and `\dt`/`\d` steps (T-0091).
- Changed since its handoff: T-1110 step 11 (a second code for a member who has one) failed on `referral_code_pkey`; `identity/0012`
  (T-1137) dropped that primary key, so it now fails on `referral_code_party_generation_idx`. T-1110's step 30d and the other cases hold.
  Every other recorded SQLSTATE, constraint name and row count still holds on today's schema.

## Safety lint (T-0012)

`atlas migrate lint` is Atlas Pro only since v0.38, so `lint.mjs` runs [Squawk](https://squawkhq.com)
(pinned `squawk-cli`, through `npx`) over every migration after the house rules. Squawk fails the PR on
destructive and locking statements: `drop table` / `drop column`, `set not null`, renames, column
type changes, and a non-concurrent index on an existing table. `--assume-in-transaction` matches how
Atlas applies each file. Exclusions, each with its reason, live in `SQUAWK` in `lint.mjs`:

| Excluded | Why |
|---|---|
| `prefer-robust-stmts` | Atlas runs each file in one transaction and never re-applies a file, so `IF NOT EXISTS` buys nothing. |
| `prefer-bigint-over-int` | Money is already `bigint` by rule R3; counters and attempt columns stay `int`. |
| `require-statement-timeout`, `require-lock-timeout` | Pre-launch with no live traffic; revisit with the first migration against a live table. |
| `ban-char-field` | `char(3)` ISO currency codes are intentional (`ledger.currency`). |
| path `ledger/0003_transfers.sql` | Applied pre-launch; its index on a 0001 table had no live rows to lock. |

A statement that must break a rule carries `-- squawk-ignore <rule>` on the line before it, with the
reason in a comment (0005 drops `ledger.account_balance`: pre-launch, no live data; the cache is
rebuilt from postings).

A new migration is a new file with the next number. Never edit or delete a merged file: Atlas
checksums (`atlas.sum`) fail the build, and `lint.mjs` R8 fails on a gap.

## Expand / contract

Releases apply only **expand** migrations (additive, backwards compatible with the running code).
A **contract** step (drop column, tighten a constraint) ships one release later, after the code
stopped reading the old shape, and must carry `-- atlas:nolint destructive` with a reviewer's
name. Prod applies from CI with the `club_migrator` secret; nobody runs migrations by hand.

## Grants in one line

`club_app` may `select, insert` on `ledger.*` and nothing else there (constitution art. 3, lint
rule R4); the balance cache `post()` maintains is `ops.account_balance` (T-0012), covered by its
`select, insert, update` on `ops.*` and `agent.*`. `club_jit`
gets `select` on ledger and cards and `insert` on `ledger.journal` / `ledger.posting` for holds.
`club_readonly` is `default_transaction_read_only`. Every migration that adds a table grants
explicitly; nothing is granted to `public`.
