# Running GitHub Actions on a self-hosted runner

T-1203 (owner decision 2026-12-07): the organisation's 2,000 included Actions minutes ran out, and minutes on a self-hosted runner are
not billed. Every job in `.github/workflows/` that may run there reads its runner from the repository variable `CI_RUNS_ON`:

```yaml
runs-on: ${{ fromJSON(vars.CI_RUNS_ON || '"ubuntu-latest"') }}
```

With the variable unset, nothing changes (GitHub-hosted `ubuntu-latest`). With it set, those jobs go to the machine this page sets up.
Switching is a settings change, not a code change, and deleting the variable reverses it. `tools/release/runs-on.test.mjs` fails if a
job does not follow this rule and is not on the exception list below, or if a job that may run self-hosted can mint an OIDC token
(`id-token: write`), assume an AWS role or write to `/usr/local/bin`.

## Owner steps

1. **Create the VM.** Any cloud or a spare box: Ubuntu 24.04 LTS, x86_64, 4 vCPU, 8 GB RAM, a disk of 80 GB or more, a public IP
   for outbound traffic. SSH key login only: put your public key on it when you create it (the script refuses to run without one,
   because it turns password logins off). In the cloud firewall / security group allow inbound SSH (22) from your own address only
   and nothing else. Use this machine for nothing but CI.
2. **Get a registration token.** GitHub, `bitach-igp/zuzime` → Settings → Actions → Runners → New self-hosted runner → Linux, x64.
   Copy the token from the `./config.sh --url … --token XXXX` line (it is valid for one hour; one token registers every instance).
   Ignore the rest of that page's commands: the script does them.
3. **Run the bootstrap** as root on the VM, from a checkout or a copy of `tools/runner/setup.sh`:

   ```sh
   sudo bash setup.sh        # asks for the token (typing is not shown); 3 runner instances
   sudo bash setup.sh 2      # two instances instead
   ```

   The token is read from the prompt (or from `RUNNER_TOKEN` in the environment), never from the command line, and is not stored.
   It takes about five minutes. It is safe to run again (for example to add instances; it asks for a fresh token only then).
4. **Check** Settings → Actions → Runners: `<host>-zuz-1`, `-2` and `-3` are `Idle`, with the labels `self-hosted`, `Linux`, `X64`,
   `zuz` (and `zuz-serial` on instance 1).
5. **Switch CI over.** Settings → Secrets and variables → Actions → Variables → New repository variable:
   name `CI_RUNS_ON`, value exactly

   ```json
   ["self-hosted","linux","x64","zuz"]
   ```

   The next run of every job below uses the runner. Re-run a PR's checks to confirm.

**Roll back:** delete the `CI_RUNS_ON` variable. Do not just change its value: the two `zuz-serial` jobs (below) go to the
self-hosted instance 1 whenever the variable is set to *anything*, so only deleting it brings every job back to GitHub-hosted runners.
If the machine is down while the variable is set, jobs wait in the queue. Nothing in the repository changes either way. To retire the
machine, remove the runners on the Runners page, then delete the VM.

## Which jobs move, and which stay on GitHub-hosted runners

Moves (variable form): every job of `ci.yml`, `sandbox-contract.yml` and `loadtest.yml`, and `preview.yml`'s `contract` and `zap`
(which hold no `id-token` permission). None of these can mint an AWS token or assume an AWS role; `sandbox-contract.yml` and `loadtest.yml` do read vendor-sandbox
and staging-signing repository secrets, which then pass through the shared machine.

Serialised (`ci.yml:postgres`, whose service publishes host port 5432, and `ci.yml:openapi`, which uses the fixed path
`/tmp/base-openapi.yaml`): they take `runs-on: ${{ vars.CI_RUNS_ON && fromJSON('["self-hosted","linux","x64","zuz-serial"]') || 'ubuntu-latest' }}`,
so when `CI_RUNS_ON` is set (to any value) they run on instance 1 only, one at a time, and two PRs' copies queue instead of colliding.

Stays on `ubuntu-latest` (a fresh VM per run, never shared with pull-request code):

| Job | Why |
| --- | --- |
| `preview.yml:deploy` | mints an AWS OIDC token (non-prod CI role) and builds and pushes preview images |
| `preview.yml:destroy` | mints an AWS OIDC token (non-prod CI role) and destroys the preview |
| `preview-app.yml:deploy` | mints an AWS OIDC token (the standing preview role) and builds, pushes and applies the standing preview API (T-1482) |
| `terraform-plan.yml:plan` | mints an AWS OIDC token (the plan role) and reads staging state |
| `deploy.yml:verify` | first job of the staging deploy chain; its result gates the job that assumes the staging-deploy role |
| `deploy.yml:deploy` | assumes the staging-deploy role (OIDC subject `environment:staging`) and applies Terraform to staging |
| `deploy-web.yml:deploy` | assumes the non-prod CI role and its staging deploy role and publishes the staging web site |
| `deploy-web.yml:associations` | assumes the non-prod CI role and its staging deploy role and publishes the staging association files (T-1903) |
| `release.yml:resolve` | decides which commit becomes a release image; a tampered host could hand the build a commit not on `main` |
| `release.yml:image` | builds and pushes the images prod runs; a shared Docker daemon and layer cache could poison them |
| `release.yml:record` | mints an AWS OIDC token (the release role) and writes the release record of digests deploys trust (T-0087) |
| `release.yml:summary` | part of the release chain; kept with it so `release.yml` is one trust domain |
| `release.yml:handoff` | mints an AWS OIDC token (the prod handoff role, then the pipeline's starter role) to start the prod pipeline (T-0079) |
| `release.yml:remigrate-preview` | holds the repository's only `actions: write` token, to dispatch `preview-app`, a workflow that assumes an AWS role (T-1583); part of the release chain |
| `mobile-build.yml:build` | reads the `mobile-prod` environment's `EXPO_TOKEN` and submits store builds |

Why: the machine is persistent and shared. A pull request, or a malicious package pulled in by `pnpm install`, can leave something
running or planted on it that steals a later job's OIDC token or credentials, or reports a check green that should have failed. Any
job that can mint a cloud credential, holds a production secret or produces what production runs therefore stays on a fresh hosted VM.
These jobs still use hosted minutes: while the included minutes are exhausted they will not start until the monthly reset, unless the
organisation sets a small Actions budget (Settings → Billing and plans → Budgets). Preview environments and Terraform plans on PRs
are affected the same way.

## What the bootstrap installs (`tools/runner/setup.sh`)

- A `runner` user with no password, no sudo and no crontab, in the `docker` group only. Three runner instances in
  `/home/runner/actions-runner-{1,2,3}`, each a systemd service running one job at a time, each with its own `HOME`
  (`/home/runner/home-N`). Instance 1 also carries the label `zuz-serial`.
- The Actions runner v2.338.0, checked against the SHA-256 GitHub publishes; it then updates itself as GitHub releases new versions.
- Docker Engine from Docker's apt repository (key fingerprint checked), with Buildx. Postgres **service containers**, `container:`
  jobs (Semgrep) and Docker commands in steps work as on a GitHub-hosted runner, because Docker is installed. Published container
  ports bind to `127.0.0.1` (Docker's own firewall rules bypass ufw, so `5432:5432` would otherwise face the internet).
- The tools the moved jobs call that a GitHub-hosted image has preinstalled: git, curl, jq, zip/unzip, build-essential, `psql` /
  `pg_isready` and the GitHub CLI (`gh`, from GitHub's apt repository). Node, pnpm, Python, Terraform and k6 are fetched per job by
  their setup actions; ci.yml installs atlas and tfsec under the job's `$RUNNER_TEMP`. No AWS CLI: no self-hosted job calls `aws`.
- Job hooks, root-owned, set in a systemd drop-in per instance (`ACTIONS_RUNNER_HOOK_JOB_STARTED` / `_COMPLETED`). Before a job the
  started hook notes the existing containers, networks and volumes. After it the completed hook removes: every container that mounts
  the instance's work dir or appeared during the job (`docker rm -f`, so `--restart=always` ones die too), except one that belongs
  to another instance's running job; the networks and volumes that appeared during the job; processes the job left running in the
  instance's service cgroup outside the runner's own process tree; the instance's `_work` directory and `HOME`; and anything written
  into `/home/runner` itself (`.gitconfig`, `.aws`, `.cache`, `.npm`, `.docker/config.json`, …). Files containers wrote as root are
  removed through a digest-pinned Alpine container that mounts only `/home/runner`.
- How the hooks stay safe: the instance number comes from the root-owned unit drop-in, found through the kernel's cgroup record of
  the hook's process, never from the job's environment (a step can set variables through `GITHUB_ENV`); it must be 1 to 99. Nothing
  is cleaned unless `/home/runner`, the instance directory, its `_work`, its `HOME` and its state directory are real directories with
  no symlink anywhere on their paths (`realpath` equals the expected path). Deletion is `find -P … -xdev -delete`, which never
  follows a symlink. `tools/runner/setup.test.mjs` runs the hook against a scratch tree with bad instance values and symlinked
  directories and checks that nothing is deleted and Docker is never called.
- Not done, and why: `PrivateTmp=yes` would give each runner its own `/tmp`, but Docker resolves `-v /tmp/…` on the host's `/tmp`,
  so ci.yml's oasdiff step would mount an empty path; a root cron sweeps runner-owned files older than 12 hours from `/tmp` and
  `/var/tmp` instead. The snapshot files are owned by the runner user because the hooks run as that user; a tampered snapshot can
  only make the hook remove fewer things, or containers that neither mount another instance's work dir nor sit on a runner network.
- `unattended-upgrades` (security updates), sshd with password and keyboard-interactive logins off, `ufw` allowing only SSH inbound,
  a nightly 04:41 `docker system prune -af --volumes` (clear of the 02:23 loadtest and 03:17 sandbox-contract schedules) and a 04:53
  sweep of stale runner-owned files in `/tmp` and `/var/tmp`.

The only credential the script leaves on disk is each runner's own registration (`.credentials`). Secrets a moved job reads (the
sandbox and staging-signing repository secrets) are in that job's process environment while it runs.

**Why cleanup hooks rather than `--ephemeral` runners.** An ephemeral runner takes one job and unregisters; bringing it back needs a
new registration token for every job, which means keeping a repository-admin credential (a PAT or a GitHub App key) on this machine,
where pull-request code can read it. An ephemeral runner also leaves the Docker daemon, its images and containers, and the rest of the
host exactly as persistent as before. The hooks clean the same per-job state without putting a stronger credential on the box.

## Security notes

- **The docker group is root-equivalent.** Any job can run `docker run -v /:/host …` and change anything on the machine, including
  the runner itself and the hooks. Even without Docker, the runner's own files (`.env`, `.path`, its binaries in
  `actions-runner-N/`) belong to the `runner` user, so a job could disable the hooks for later jobs on that instance; this is accepted
  for the same reason. The cleanup hooks remove leftovers and casual implants; they are not a security boundary against
  a determined pull request. That is why the jobs above stay on GitHub-hosted runners, and why the machine must stay dedicated.
- **The repository is private, and PR code runs on this machine.** Anyone who can push a branch can run arbitrary commands there.
  Never log in to other services from it, and never put production credentials, cloud keys or personal files on it.
- **Forks.** On a private repository, workflows from fork pull requests do not run unless allowed. Check: Settings → Actions →
  General → *Fork pull request workflows in private repositories*: "Run workflows from fork pull requests" stays **unchecked**; and
  Settings → General → *Allow forking* (and the organisation's *Repository forking* policy) is off if no one needs forks.
- **Runner access.** The runners are registered to this repository only (not an organisation runner group), so no other repository
  can send jobs to them.
- **Updates.** Ubuntu security updates install themselves; the runner updates itself. Re-run `setup.sh` to pick up Docker and tool
  upgrades; it restarts Docker and the runner services, so do it when no job is running.
- **Disk.** If the disk fills, `docker system prune -af --volumes` by hand, or grow the disk; the nightly prune normally keeps it in
  check.
