# RUN-08 Restore from backup
Owner: on-call engineer, with finance on-call · Severity: SEV1 · Last tested: never
Alert: DR declared by the on-call engineer and one founder after data loss or corruption that a correction cannot fix
Related: REQ-LED-001, REQ-LED-004; every money flag; `ops.account_balance`; `infra/terraform` (RDS, PITR with RPO 5 minutes)

## First five minutes
1. Stop writes: flip every money flag off through two admins, then the maintenance banner; the API answers `FEATURE_OFF` for money and the app shows the status page.
2. Pick the restore point: the last moment before the loss, in UTC, from the incident timeline. Say it in `#incidents` before restoring.
3. Restore PITR to a new RDS instance; never over the live one. The live instance is evidence.
4. Tell the bank contact: money features are paused for a restore.

## Resolution path
- Ledger first: on the restored instance, run the migrations to the current version (`node db/migrate.mjs`), then the balance proof, read only, with the command `apps/worker/src/ledger/balance-proof-cli.ts` (T-1727). It runs the same three queries as the nightly `BalanceProof` (`readBalanceProof`), inside a read only transaction that it refuses to run without, never opens an ops case and prints names, booleans and counts only. The proof must pass before anything else; if it does not, the restore point is wrong. From a one-off task of the worker's task definition, which supplies the image, `DATABASE_URL` and `PGPASSWORD`, with the host in `DATABASE_URL` replaced by the restored instance's address and nothing else changed (the network configuration is the one of `docs/setup/bootstrap.md`, "Run it"; the container is named like the task family):

  ```sh
  aws ecs run-task --cluster zuz-<env> --launch-type FARGATE --task-definition zuz-<env>-worker-il \
    --network-configuration '{"awsvpcConfiguration":{"subnets":[<private subnets>],"securityGroups":[<worker security group>],"assignPublicIp":"DISABLED"}}' \
    --overrides '{"containerOverrides":[{"name":"zuz-<env>-worker-il","command":["node","--experimental-strip-types","--disable-warning=ExperimentalWarning","src/ledger/balance-proof-cli.ts"],"environment":[{"name":"DATABASE_URL","value":"<the task definition value with the restored instance as host>"}]}]}'
  ```

  Before running it, check that the host in `DATABASE_URL` is the restored instance's: without the override the task proves the LIVE database, and the output does not say which database it read.

  From a checkout that can reach the restored instance: `DATABASE_URL=<url> node --experimental-strip-types --disable-warning=ExperimentalWarning apps/worker/src/ledger/balance-proof-cli.ts`. Read the task's log: `balance proof: passed` or `balance proof: FAILED`, then `accounts checked`, `postings`, `currencies`, `drift breaks`, `unbalanced journals` and `system total breaks` as counts (no account id is printed; to find a break, query the restored copy by hand). The exit code is 0 only for a pass. `vacuous: ledger has no postings` means the pass checked nothing: it does not show that balances survived the restore.
- Rebuild the balance cache only here: `rebuildBalanceCache` runs under `club_migrator` with the money flags off and rewrites `ops.account_balance` from the postings. It is the one time the cache is written outside the app.
- Reconcile against every provider for the window since the restore point (`ReconJob` per provider); every transfer the providers settled that the restored ledger lacks becomes a case, and a journal with two-person approval.
- Point the app at the restored instance; re-enable flags in the order Tab 1 lists, each with two admins, checking reconciliation after each.
- Keep the old instance for 30 days.

## Member message
Status page: "We paused payments and cards for maintenance at {time}. Balances will be back shortly; nothing is lost." Update it every 30 minutes until done. · Channel: banner and status page

## Verify it is over
- Balance proof passing; reconciliation at zero breaks for every provider over the window.
- Every money flag back on; the maintenance banner off.
- Post-incident note within 2 business days, with the RPO actually achieved.
