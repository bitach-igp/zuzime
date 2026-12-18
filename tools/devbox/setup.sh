#!/usr/bin/env bash
# Dev box bootstrap (T-1684). Run as root on a fresh Ubuntu 24.04 x86_64 VM:
#
#   sudo bash setup.sh --pubkey <file> --ssh-from <address or CIDR>
#
# Owner steps (docs/setup/dev-box.md): make an ed25519 key on the PC; create the VM with no cloud credential on it; allow SSH from
# your own address only in the provider's firewall; copy tools/devbox/ to the box; run the line above; check `ssh dev@<box>`;
# then install Claude Code and fill ~dev/.config/zuz/sandbox.env by hand on the box (never paste its values anywhere else).
#
# Both arguments are required and carry no secret. The address is given here, on the box, and never written into the repository.
# The script reads nothing from the environment, argv or stdin that is a secret. It is idempotent: a re-run replaces dev's key and the
# firewall rule, and never touches an existing sandbox.env.
#
# What it does: user `dev` (password locked, no sudo or docker group, key from --pubkey); sshd with keys only; ufw with SSH from
# --ssh-from as the only inbound rule; apt tools; Node.js 22 at a pinned version checked against its published SHA-256; pnpm at the
# version of the root package.json; unattended upgrades; an empty-valued sandbox.env template; /usr/local/bin/zuz-env.
# This machine is NEVER a GitHub Actions runner (the repository is public: a fork pull request would run on a box that holds
# credentials), and the script installs no runner, no Docker, no cron job and no cloud tool.
set -euo pipefail

# --- Pins ---------------------------------------------------------------------------------------------------------------------------
# Node.js 22.24.0 linux-x64 tarball; the SHA-256 nodejs.org publishes in SHASUMS256.txt for node-v22.24.0-linux-x64.tar.gz
# (copied from https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt on 2026-12-18).
NODE_VERSION="22.24.0"
NODE_SHA256="041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463"
# Equal to the packageManager field of the root package.json (the test checks).
PNPM_VERSION="10.28.0"

DEV_USER="dev"
# ZUZ_DEV_HOME and OS_RELEASE_FILE are test hooks only: under sudo, env_reset strips them, so on a real run they are never set.
DEV_HOME="${ZUZ_DEV_HOME:-/home/${DEV_USER}}"
AUTH_KEYS="${DEV_HOME}/.ssh/authorized_keys"
ENV_FILE="${DEV_HOME}/.config/zuz/sandbox.env"
DROPIN="/etc/ssh/sshd_config.d/00-zuz-devbox.conf"
OS_RELEASE_FILE="${OS_RELEASE_FILE:-/etc/os-release}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  echo "usage: sudo bash $0 --pubkey <file> --ssh-from <address or CIDR>" >&2
  exit 2
}
refuse() { echo "$*" >&2; exit 2; }

# --- Arguments: nothing changes until both are valid --------------------------------------------------------------------------------
PUBKEY=""
SSH_FROM=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --pubkey) [ "$#" -ge 2 ] || usage; PUBKEY="$2"; shift 2 ;;
    --ssh-from) [ "$#" -ge 2 ] || usage; SSH_FROM="$2"; shift 2 ;;
    *) usage ;;
  esac
done
[ -n "$PUBKEY" ] && [ -n "$SSH_FROM" ] || usage

[ -f "$PUBKEY" ] && [ -r "$PUBKEY" ] || refuse "--pubkey: not a readable file"
if grep -q 'PRIVATE KEY' "$PUBKEY"; then refuse "--pubkey: that file holds a private key; give the .pub file"; fi
KEY_RE='^(ssh-ed25519|ecdsa-sha2-nistp256|sk-ssh-ed25519@openssh\.com) '
grep -Eq "$KEY_RE" "$PUBKEY" || refuse "--pubkey: needs an ed25519 or ecdsa-sha2-nistp256 public key (RSA is refused)"
if command -v ssh-keygen >/dev/null 2>&1; then
  grep -E "$KEY_RE" "$PUBKEY" | ssh-keygen -lf - >/dev/null 2>&1 || refuse "--pubkey: ssh-keygen does not accept that key"
fi

# An IPv4 or IPv6 address, or a CIDR; never a /0 (0.0.0.0/0, ::/0).
valid_ssh_from() {
  local v="$1" addr mask="" o
  addr="${v%%/*}"
  [[ "$v" == */* ]] && mask="${v#*/}"
  case "$addr" in 127.* | ::1 | 0:0:0:0:0:0:0:1) return 1 ;; esac
  if [[ "$addr" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
    for o in "${BASH_REMATCH[@]:1}"; do [ "$((10#$o))" -le 255 ] || return 1; done
    [ -z "$mask" ] && return 0
    [[ "$mask" =~ ^[0-9]{1,2}$ ]] && [ "$((10#$mask))" -ge 16 ] && [ "$((10#$mask))" -le 32 ]
  elif [[ "$addr" =~ ^[0-9A-Fa-f:]+$ ]] && [[ "$addr" == *:*:* ]] && [[ "$addr" != *:::* ]]; then
    [ -n "${addr//[0:]/}" ] || return 1
    [ -z "$mask" ] && return 0
    [[ "$mask" =~ ^[0-9]{1,3}$ ]] && [ "$((10#$mask))" -ge 48 ] && [ "$((10#$mask))" -le 128 ]
  else
    return 1
  fi
}
case "$SSH_FROM" in 0.0.0.0/0 | ::/0) refuse "--ssh-from: refusing the whole internet" ;; esac
valid_ssh_from "$SSH_FROM" || refuse "--ssh-from: needs an IPv4 or IPv6 address or CIDR (not /0)"

# Never write through a symlink: every path below must be a plain file or directory (or missing).
for p in "$DEV_HOME/.ssh" "$AUTH_KEYS" "$DEV_HOME/.config" "$DEV_HOME/.config/zuz" "$ENV_FILE"; do
  [ ! -L "$p" ] || refuse "refusing: ${p} is a symlink"
done

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
[ "$(uname -m)" = "x86_64" ] || { echo "x86_64 only" >&2; exit 1; }
# shellcheck source=/dev/null
. "$OS_RELEASE_FILE"
[ "${ID:-}" = "ubuntu" ] && [ "${VERSION_ID:-}" = "24.04" ] || { echo "Ubuntu 24.04 only" >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
log() { printf '\n== %s\n' "$*"; }

# Fetch a file, then refuse it unless its SHA-256 matches. Nothing downloaded is ever piped to a shell.
fetch_verified() {
  local url="$1" sha="$2" out="$3"
  curl -fsSL --retry 3 -o "$out" "$url"
  echo "${sha}  ${out}" | sha256sum -c --quiet - || { echo "checksum mismatch for ${url}" >&2; rm -f "$out"; exit 1; }
}

log "base packages"
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg git jq unzip build-essential postgresql-client unattended-upgrades ufw shellcheck

log "Node.js ${NODE_VERSION}"
NODE_DIR="/opt/node-v${NODE_VERSION}"
if [ ! -x "${NODE_DIR}/bin/node" ]; then
  tarball="$(mktemp --suffix=.tar.gz)"
  fetch_verified "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz" "$NODE_SHA256" "$tarball"
  mkdir -p "$NODE_DIR"
  tar -xzf "$tarball" -C "$NODE_DIR" --strip-components=1
  rm -f "$tarball"
fi
for bin in node npm npx; do ln -sf "${NODE_DIR}/bin/${bin}" "/usr/local/bin/${bin}"; done

log "pnpm ${PNPM_VERSION}"
npm install -g "pnpm@${PNPM_VERSION}"
ln -sf "${NODE_DIR}/bin/pnpm" /usr/local/bin/pnpm

log "user ${DEV_USER} (no extra groups, password locked)"
if ! id "$DEV_USER" >/dev/null 2>&1; then
  useradd --create-home --home-dir "$DEV_HOME" --shell /bin/bash "$DEV_USER"
fi
usermod --groups "" "$DEV_USER"
passwd --lock "$DEV_USER" >/dev/null
rm -f "/etc/sudoers.d/${DEV_USER}"
# Everything inside the dev user's home is written AS dev (runuser), so a symlink swapped in after the early check gains root nothing.
as_dev() { runuser -u "$DEV_USER" -- "$@"; }
# Writes stdin to a dev path through fd 0 (dev cannot re-open root's pipe as /dev/stdin); umask 077 gives a 0600 file.
# shellcheck disable=SC2016 # the single quotes are deliberate: "$1" is expanded by the inner sh, not here
as_dev_write() { runuser -u "$DEV_USER" -- sh -c 'umask 077; cat >"$1" && chmod 600 "$1"' sh "$1"; }
as_dev install -d -m 0700 "${DEV_HOME}/.ssh"
# Only the accepted key lines are installed; a re-run replaces the file with the given key.
grep -E "$KEY_RE" "$PUBKEY" | as_dev_write "$AUTH_KEYS"

log "sandbox env template (names only; an existing file is never touched)"
as_dev install -d -m 0700 "${DEV_HOME}/.config"
as_dev install -d -m 0700 "${DEV_HOME}/.config/zuz"
if [ ! -e "$ENV_FILE" ]; then
  as_dev_write "$ENV_FILE" <<'ENV'
# sandbox and staging only, never production; fill by hand on the box
CROWDED_SANDBOX_TOKEN=
CROWDED_SANDBOX_CHAPTER_ID=
# staging names are added the same way: NAME= and the value typed on the box
ENV
fi

log "zuz-env"
install -m 0755 -o root -g root "${SCRIPT_DIR}/zuz-env" /usr/local/bin/zuz-env

log "sshd: keys only"
# Refuse to turn passwords off on a machine nobody can reach with a key.
[ -s "$AUTH_KEYS" ] || { echo "no key in ${AUTH_KEYS}: refusing to disable password logins" >&2; exit 1; }
install -d -m 0755 /etc/ssh/sshd_config.d
# 00- sorts before cloud-init's 50-cloud-init.conf; sshd keeps the first value it reads.
cat >"$DROPIN" <<'SSHD'
# T-1684: SSH keys only.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
AllowAgentForwarding yes
SSHD
chmod 0644 "$DROPIN"
sshd -t || { rm -f "$DROPIN"; echo "sshd -t failed: the drop-in was removed" >&2; exit 1; }
systemctl reload ssh 2>/dev/null || systemctl restart ssh

log "ufw: SSH from ${SSH_FROM} only"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
# After a recovery ufw is off and lists no rules: turn it on first so the delete loop can see (and remove) the old address.
UFW_STATE=$(ufw status || true)
if grep -q '^Status: inactive' <<<"$UFW_STATE"; then ufw --force enable >/dev/null; fi
# A new address replaces the old rule: delete every rule this script made before adding the new one.
while num="$(ufw status numbered | sed -n 's/^\[ *\([0-9][0-9]*\)\].*zuz-devbox-ssh.*$/\1/p' | head -n 1)" && [ -n "$num" ]; do
  ufw --force delete "$num" >/dev/null
done
ufw allow from "$SSH_FROM" to any port 22 proto tcp comment zuz-devbox-ssh >/dev/null
ufw --force enable >/dev/null

log "unattended-upgrades"
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
APT
systemctl enable --now unattended-upgrades

log "done"
echo "Dev box ready. Check with: ssh ${DEV_USER}@<box>. Next steps: docs/setup/dev-box.md"
