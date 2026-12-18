# The dev box: an always-on Ubuntu machine for development over SSH

T-1684 (owner request 2026-12-18). One small Linux machine that is always on, so there is one place to run Claude Code over SSH, keep
the sandbox and staging parameters in one file only you can read, and run the sandbox probes while you develop. The PC and its
`handoff/desktop/` flow stay for anything that needs Docker, a phone or a browser sign-in.

## What the box is and is not

- It is for development with Claude Code over SSH and for the sandbox probes. Sandbox and staging values only: **never production**.
- It is **never an Actions runner**, for any repository. The repository `bitach-igp/zuzime` is public, so a workflow started by a fork
  pull request would run someone else's code on a machine that holds your sandbox credentials and a signed-in Claude Code. T-1585,
  T-1604 and T-1588 already rule that no self-hosted runner is registered to the public repository. Jobs on GitHub-hosted runners cost
  no minutes for a public repository, so registering the box would save nothing. The runner box of T-1203
  (`docs/setup/self-hosted-runner.md`) is a different machine that holds no credential; this one holds credentials by design, so one
  machine cannot be both. `setup.sh` installs no runner, and its test checks that.
- The SSH address is never written into the repository (`docs/setup/public-repo.md`): you give it on the box when you run the script.

## Sizing

AWS EC2 in **us-east-1**, in your own AWS account and never the production account:

- instance type `t3.large` (2 vCPU, 8 GB RAM); `t3.xlarge` (4 vCPU, 16 GB) is the step up if `pnpm typecheck` is too slow;
- a 60 GB gp3 volume, Ubuntu 24.04 x86_64;
- one Elastic IP, so the address survives a stop and start;
- **no instance profile** (IAM role) attached, so the box holds no AWS credential.

## Cost (estimate, 2026-12-18)

This is an estimate from the public price pages (<https://aws.amazon.com/ec2/pricing/on-demand/>,
<https://aws.amazon.com/ebs/pricing/>, <https://aws.amazon.com/vpc/pricing/>); check them before you rely on it. For `t3.large`
on-demand in us-east-1, always on: roughly 60 US dollars a month for the instance, about 5 for the 60 GB volume and a few for the
Elastic IP's public IPv4 address. A stopped instance bills no compute but still bills its disk and the reserved IP.

## Create and harden

1. On the PC make an ed25519 key: `ssh-keygen -t ed25519`. Only the `.pub` file leaves the PC.
2. In the EC2 console (us-east-1) import the public key as a key pair and launch the instance with it: `t3.large`, 60 GB gp3, Ubuntu
   24.04, **no instance profile**. Allocate an Elastic IP and attach it.
3. Set the security group to SSH (22) inbound from your own address only (`/32`), the same rule as ufw, and nothing else.
4. Copy the folder to the box with the image's own user (`ubuntu` on the Ubuntu image): `scp -r tools/devbox ubuntu@<box>:` and the
   public key beside it.
5. On the box: `sudo bash setup.sh --pubkey <file> --ssh-from <address>` (an address or a CIDR such as `203.0.113.7/32`). The script
   refuses, and changes nothing, for a missing or RSA key, a file with a private key, `0.0.0.0/0` or `::/0`. It creates the user `dev`
   (no sudo, no docker, no password), turns SSH passwords off, opens ufw to your address only, installs Node 22 and pnpm, and puts the
   `zuz-env` helper in `/usr/local/bin`. Admin work uses the image's own sudo user (`ubuntu`), not `dev`.
6. Check from the PC: `ssh dev@<box>`.

**When your home address changes.** Before it changes, if the old address still works, re-run `setup.sh` with the new `--ssh-from`
first, then update the security group rule. If the old address is already gone, both firewalls block you: EC2 Instance Connect is SSH
from AWS's range (blocked by both), SSM needs an instance profile (this box has none) and the serial console needs a password (this box
has none). Recovery: stop the instance, detach its root volume, attach it to a second small rescue instance in the same region and mount it. On the
mounted volume set `ENABLED=no` in `/etc/ufw/ufw.conf` (ufw stores rule comments encoded, so the old rule cannot be found by name, and
deleting it would leave `default deny incoming`). Unmount, reattach the volume and change the security group to the new `/32`. Boot, SSH
in as the instance's default user (`ubuntu`) and re-run `sudo bash setup.sh --pubkey <file> --ssh-from <new>`: it replaces the rule and
turns ufw back on. That is the cost of the double firewall; a stable address or a VPN avoids it.

## Repo and git

As `dev`, clone the public repository over HTTPS, then `pnpm install --frozen-lockfile`. To push, connect with `ssh -A dev@<box>` so your
PC's SSH agent signs for you and no key is stored on the box. Never use a classic personal access token.

## Claude Code

Installing it is an owner step. As `dev`, with the version you pick:

```sh
npm install -g --prefix ~/.local @anthropic-ai/claude-code@<version>
```

Add `~/.local/bin` to your PATH, run `claude` and sign in interactively. The sign-in stays in `~/.claude`.

## Filling the env file by hand

`setup.sh` creates `~/.config/zuz/sandbox.env` (mode 600) with names and no values. Type the values on the box: `nano ~/.config/zuz/sandbox.env`.
Never paste them into a chat, a commit, a PR or a handoff file. Check with `zuz-env -- node tools/crowded-card-probe.mjs --check`, which
prints `set` or `missing` and never a value. Sandbox and staging only: **never production**. `zuz-env` refuses a production-looking
name or a base URL that is not the sandbox, and a file that is not mode 600. A re-run of `setup.sh` never overwrites the file.

`zuz-env` starts a shell with those variables, or runs one command: `zuz-env -- <command>`. The file never reaches `~/.bashrc`.

## Running the probes

- The T-1683 card probe: `CROWDED_CARD_PROBE=1 zuz-env -- node tools/crowded-card-probe.mjs`. Use `--lost` only as
  `handoff/desktop/T-1683-crowded-card-probe.md` says.
- The T-1651 shapes block:
  `SANDBOX_CONTRACTS=1 zuz-env -- pnpm --filter @zuz/adapters exec vitest run src/sandbox.contract.test.ts -t "Crowded ACH shape sandbox" --reporter=verbose`

Paste output with the same redaction rule as the handoff results (no ids, no digit runs, no values).

## When the PC is still needed

Docker, `psql` against the real local Postgres, a phone, a browser sign-in: use the `handoff/desktop/` flow as before.

## Snapshots, saving cost, retiring the box

- Take a weekly EBS snapshot. It holds `sandbox.env` and the Claude sign-in, so it is as sensitive as the box: never share it or make it
  public. Code lives in git, not in the snapshot.
- Stop the instance from the console when you do not need it; the disk and the Elastic IP still bill.
- To retire the box: rotate the sandbox token in Crowded, sign Claude Code out, delete the instance, its volume, its snapshots and the
  Elastic IP.

## If the box may be compromised

Rotate the sandbox and staging credentials, revoke the SSH key, delete the instance and rebuild it from the script.
