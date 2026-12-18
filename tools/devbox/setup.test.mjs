// Tests for tools/devbox/setup.sh and tools/devbox/zuz-env (T-1684): the dev box bootstrap and the env helper. No network, nothing run
// as root, no cloud. setup.sh is only run on its refusal paths, under a stub PATH that records every call; zuz-env is run for real
// against scratch files. Run by the root `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const setupPath = path.join(here, 'setup.sh');
const helperPath = path.join(here, 'zuz-env');
const guidePath = path.join(root, 'docs', 'setup', 'dev-box.md');
const setupText = fs.readFileSync(setupPath, 'utf8');
const helperText = fs.readFileSync(helperPath, 'utf8');
const noComments = (t) =>
  t
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n');
const code = noComments(setupText);
const helperCode = noComments(helperText);

/** A public key file: a real ed25519 one when ssh-keygen exists (setup.sh checks it with `ssh-keygen -lf`), else a stand-in. */
function makeKey(dir, name) {
  const f = path.join(dir, name);
  const r = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'owner@pc', '-f', f], { encoding: 'utf8' });
  if (r.status === 0) {
    fs.rmSync(f);
    return f + '.pub';
  }
  fs.writeFileSync(f + '.pub', 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5ExampleOnly owner@pc\n');
  return f + '.pub';
}
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const hasShellcheck = () => spawnSync('shellcheck', ['--version'], { encoding: 'utf8' }).status === 0;
const indexOfRe = (t, re) => t.search(re);

test('setup.sh and zuz-env parse with bash -n', () => {
  for (const f of [setupPath, helperPath]) {
    const r = spawnSync('bash', ['-n', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
});

test('both scripts are shellcheck-clean when shellcheck is installed', (t) => {
  if (!hasShellcheck()) {
    t.skip('shellcheck is not installed');
    return;
  }
  const r = spawnSync('shellcheck', [setupPath, helperPath], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('the Node version and its SHA-256 are pinned and checked; pnpm equals packageManager; nothing is piped to a shell', () => {
  assert.match(setupText, /^NODE_VERSION="22\.\d+\.\d+"$/m);
  assert.match(setupText, /^NODE_SHA256="[0-9a-f]{64}"$/m);
  assert.match(code, /fetch_verified "https:\/\/nodejs\.org\/dist\/v\$\{NODE_VERSION\}\/node-v\$\{NODE_VERSION\}-linux-x64\.tar\.gz" "\$NODE_SHA256"/);
  assert.match(code, /sha256sum -c/);
  assert.match(code, /\/opt\/node-v\$\{NODE_VERSION\}/);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const want = /^pnpm@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager)?.[1];
  assert.ok(want, 'package.json has packageManager pnpm@x.y.z');
  assert.equal(/^PNPM_VERSION="([^"]+)"$/m.exec(setupText)?.[1], want);
  assert.match(code, /npm install -g "?pnpm@\$\{PNPM_VERSION\}"?/);
  for (const c of [code, helperCode]) {
    assert.doesNotMatch(c, /(curl|wget)[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/);
    assert.doesNotMatch(c, /(ba|z|da)?sh\s+(-c\s+)?["']?\$\((curl|wget)/);
    assert.doesNotMatch(c, /(ba|da)?sh\s+<\(\s*(curl|wget)/);
  }
});

// --- Refusals run under a stub PATH that records every call ----------------------------------------------------------------------
const RECORDED = ['apt-get', 'useradd', 'usermod', 'ufw', 'sshd', 'systemctl', 'install', 'passwd', 'chown', 'npm', 'curl'];

function stubMachine({ uid = '0', arch = 'x86_64', osRelease = 'ID=ubuntu\nVERSION_ID="24.04"\n' } = {}) {
  const dir = tmp('zuz-devbox-stub-');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(log, '');
  for (const name of RECORDED) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >>"${log}"\nexit 0\n`, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(bin, 'id'), `#!/bin/sh\necho ${uid}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'uname'), `#!/bin/sh\necho ${arch}\n`, { mode: 0o755 });
  const rel = path.join(dir, 'os-release');
  fs.writeFileSync(rel, osRelease);
  return { dir, bin, log, rel };
}

function runSetup(args, machine) {
  const r = spawnSync('bash', [setupPath, ...args], {
    encoding: 'utf8',
    env: { PATH: `${machine.bin}:/usr/bin:/bin`, OS_RELEASE_FILE: machine.rel, HOME: machine.dir, ...(machine.devHome ? { ZUZ_DEV_HOME: machine.devHome } : {}) },
  });
  return { ...r, calls: fs.readFileSync(machine.log, 'utf8') };
}

test('the call recorder works', () => {
  const m = stubMachine();
  const r = spawnSync('bash', ['-c', 'apt-get update'], { env: { PATH: `${m.bin}:/usr/bin:/bin` } });
  assert.equal(r.status, 0);
  assert.match(fs.readFileSync(m.log, 'utf8'), /^apt-get update$/m);
});

test('setup.sh refuses bad arguments with exit 2 and changes nothing', () => {
  const dir = tmp('zuz-devbox-keys-');
  const ed = makeKey(dir, 'id_ed25519');
  const rsa = path.join(dir, 'id_rsa.pub');
  fs.writeFileSync(rsa, 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQExample owner@pc\n');
  const priv = path.join(dir, 'private');
  fs.writeFileSync(priv, '-----BEGIN OPENSSH PRIVATE KEY-----\nxxxx\n-----END OPENSSH PRIVATE KEY-----\n');
  const mixed = path.join(dir, 'mixed');
  fs.writeFileSync(mixed, fs.readFileSync(ed, 'utf8') + '-----BEGIN OPENSSH PRIVATE KEY-----\n');
  const from = '203.0.113.7/32';
  const cases = [
    ['no --pubkey', ['--ssh-from', from]],
    ['unreadable file', ['--pubkey', path.join(dir, 'missing'), '--ssh-from', from]],
    ['a directory', ['--pubkey', dir, '--ssh-from', from]],
    ['an RSA key', ['--pubkey', rsa, '--ssh-from', from]],
    ['a private key', ['--pubkey', priv, '--ssh-from', from]],
    ['a public key and a private key in one file', ['--pubkey', mixed, '--ssh-from', from]],
    ['no --ssh-from', ['--pubkey', ed]],
    ['0.0.0.0/0', ['--pubkey', ed, '--ssh-from', '0.0.0.0/0']],
    ['::/0', ['--pubkey', ed, '--ssh-from', '::/0']],
    ['a /0 of any kind', ['--pubkey', ed, '--ssh-from', '203.0.113.0/0']],
    ['not an address', ['--pubkey', ed, '--ssh-from', 'home']],
    ['an octet over 255', ['--pubkey', ed, '--ssh-from', '203.0.113.256']],
    ['a mask over 32', ['--pubkey', ed, '--ssh-from', '203.0.113.7/33']],
    ['an IPv4 mask below /16', ['--pubkey', ed, '--ssh-from', '203.0.113.0/15']],
    ['an IPv6 mask below /48', ['--pubkey', ed, '--ssh-from', '2001:db8::/47']],
    ['loopback', ['--pubkey', ed, '--ssh-from', '127.0.0.1']],
    ['IPv6 loopback', ['--pubkey', ed, '--ssh-from', '::1']],
    ['an unknown option', ['--pubkey', ed, '--ssh-from', from, '--token', 'x']],
    ['a stray argument', ['--pubkey', ed, '--ssh-from', from, 'extra']],
  ];
  for (const [name, args] of cases) {
    const m = stubMachine();
    const r = runSetup(args, m);
    assert.equal(r.status, 2, `${name}: exit 2, got ${r.status} ${r.stderr}`);
    assert.equal(r.calls, '', `${name}: no call was made, got ${r.calls}`);
  }
});

test('setup.sh refuses a non-root user, another architecture and another OS before any change', () => {
  const dir = tmp('zuz-devbox-keys-');
  const ed = makeKey(dir, 'k');
  const args = ['--pubkey', ed, '--ssh-from', '203.0.113.7/32'];
  const machines = {
    'not root': stubMachine({ uid: '1000' }),
    'not x86_64': stubMachine({ arch: 'aarch64' }),
    'not Ubuntu': stubMachine({ osRelease: 'ID=debian\nVERSION_ID="12"\n' }),
    'not 24.04': stubMachine({ osRelease: 'ID=ubuntu\nVERSION_ID="22.04"\n' }),
  };
  for (const [name, m] of Object.entries(machines)) {
    const r = runSetup(args, m);
    assert.equal(r.status, 1, `${name}: exit 1, got ${r.status} ${r.stderr}`);
    assert.equal(r.calls, '', `${name}: no call was made, got ${r.calls}`);
  }
});

test('the argument checks come before any change in the script', () => {
  const first = indexOfRe(code, /\bapt-get\b|\buseradd\b|\bufw\b|\bsshd -t\b|\bsystemctl\b/);
  const checks = indexOfRe(code, /exit 2/);
  assert.ok(checks !== -1 && first !== -1 && checks < first);
  assert.match(code, /0\.0\.0\.0\/0/);
  assert.match(code, /::\/0/);
  assert.match(code, /PRIVATE KEY/);
  assert.match(code, /ssh-ed25519\|ecdsa-sha2-nistp256\|sk-ssh-ed25519@openssh\\\.com/);
  assert.doesNotMatch(code, /ssh-rsa/);
});

test('the dev user has no sudo or docker group; keys, sshd and ufw are set as the card says', () => {
  assert.match(code, /useradd[^\n]*--shell \/bin\/bash/);
  assert.match(code, /passwd --lock "\$DEV_USER"/);
  assert.match(code, /usermod --groups "" "\$DEV_USER"/);
  assert.match(code, /rm -f "\/etc\/sudoers\.d\/\$\{DEV_USER\}"/);
  assert.doesNotMatch(code, /NOPASSWD|usermod[^\n]*\b(sudo|docker)\b|--groups[^\n]*\b(sudo|docker)\b/);
  assert.match(code, /as_dev install -d -m 0700 "\$\{DEV_HOME\}\/\.ssh"/);
  assert.match(code, /as_dev_write "\$AUTH_KEYS"/);
  // sshd: the drop-in, and the lock-out guard before it.
  assert.match(code, /^PasswordAuthentication no$/m);
  assert.match(code, /^KbdInteractiveAuthentication no$/m);
  assert.match(code, /^PermitRootLogin prohibit-password$/m);
  assert.match(code, /^AllowAgentForwarding yes$/m);
  assert.match(code, /sshd_config\.d\/00-zuz-devbox\.conf/);
  const guard = indexOfRe(code, /\[ -s "\$AUTH_KEYS" \]/);
  const dropin = indexOfRe(code, /cat >"\$DROPIN"/);
  assert.ok(guard !== -1 && dropin !== -1 && guard < dropin, 'the authorized_keys guard precedes the drop-in');
  assert.ok(indexOfRe(code, /sshd -t/) > dropin);
  // ufw.
  assert.match(code, /ufw default deny incoming/);
  assert.match(code, /ufw default allow outgoing/);
  assert.match(code, /ufw allow from "\$SSH_FROM" to any port 22 proto tcp comment zuz-devbox-ssh/);
  const allows = code.split('\n').filter((l) => /\bufw\b.*\ballow\b/.test(l) && !/default allow/.test(l));
  assert.equal(allows.length, 1, 'one allow rule only');
  const del = indexOfRe(code, /zuz-devbox-ssh[^\n]*\n?[^\n]*ufw[^\n]*delete|ufw[^\n]*delete/);
  const add = indexOfRe(code, /ufw allow from/);
  const enable = code.lastIndexOf('ufw --force enable');
  assert.ok(del !== -1 && del < add && add < enable, 'old rules go first, the new rule is added before enable');
  assert.match(code, /unattended-upgrades/);
  assert.match(code, /APT::Periodic::Unattended-Upgrade "1";/);
  for (const p of ['ca-certificates', 'curl', 'gnupg', 'git', 'jq', 'unzip', 'build-essential', 'postgresql-client', 'ufw', 'shellcheck']) {
    assert.match(code, new RegExp(`\\b${p}\\b`));
  }
});

test('the box is not a runner and holds no cloud tool', () => {
  assert.doesNotMatch(code, /actions\/runner|actions-runner|config\.sh|svc\.sh/);
  assert.doesNotMatch(code, /\baws\b|awscli|AWS_/i);
  assert.doesNotMatch(code, /\bdocker\b|cron\.d|\.timer|\.service\b/);
});

test('the env template has names only, the sandbox comment, and is written only when missing', () => {
  const lines = setupText.split('\n');
  const start = lines.findIndex((l) => /<<'ENV'$/.test(l));
  assert.notEqual(start, -1, 'a quoted heredoc writes the template');
  const end = lines.indexOf('ENV', start + 1);
  const body = lines.slice(start + 1, end);
  assert.match(body[0], /^# sandbox and staging only, never production; fill by hand on the box/);
  const assignments = body.filter((l) => !l.startsWith('#') && l.trim() !== '');
  assert.deepEqual(assignments, ['CROWDED_SANDBOX_TOKEN=', 'CROWDED_SANDBOX_CHAPTER_ID=']);
  assert.ok(body.some((l) => /^# .*staging/.test(l)));
  const tpl = body.join('\n');
  assert.doesNotMatch(tpl, /CROWDED_CARD_PROBE|SANDBOX_CONTRACTS|CROWDED_SANDBOX_[A-Z_]*_PROBE|CROWDED_SANDBOX_BOOK_MOVE|CROWDED_BASE_URL/);
  assert.match(code, /\[ ! -e "\$ENV_FILE" \]/);
  assert.match(code, /as_dev_write "\$ENV_FILE"/);
  assert.doesNotMatch(code, /\bchown (?!-h)/, 'chown never follows a symlink');
  assert.match(code, /as_dev install -d -m 0700 "\$\{DEV_HOME\}\/\.config\/zuz"/);
  assert.doesNotMatch(code, /(cat|grep|source|\.)\s+"?\$ENV_FILE"?\s*(\||$)/m, 'an existing file is never read');
  assert.match(code, /install -m 0755 -o root -g root "\$\{SCRIPT_DIR\}\/zuz-env" \/usr\/local\/bin\/zuz-env/);
});

test('no secret is read, taken from argv or printed, and no file holds a token-like value or a real address', () => {
  for (const c of [code, helperCode]) {
    assert.doesNotMatch(c, /\bread\b[^\n]*\s-[A-Za-z]*[sp]\b/, 'no prompt for a secret');
    assert.doesNotMatch(c, /--token|--password|--secret/);
    assert.doesNotMatch(c, /(echo|printf)[^\n]*\$\{?(value|val|line|raw|NAME|name)\b/);
  }
  assert.doesNotMatch(code, /\bread\b/, 'setup.sh reads nothing from stdin');
  const files = [setupPath, helperPath, fileURLToPath(import.meta.url), guidePath];
  for (const f of files) {
    const body = fs.readFileSync(f, 'utf8');
    for (const [i, l] of body.split('\n').entries()) {
      if (/NODE_SHA256/.test(l)) continue;
      assert.doesNotMatch(l, /[A-Za-z0-9+/=]{40,}/, `${path.basename(f)}:${i + 1} looks like a token`);
      for (const ip of l.match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g) ?? []) {
        // Only version-like numbers in these files are allowed to be four-part: documentation ranges and 0.0.0.0 are.
        assert.match(ip, /^(0\.0\.0\.0|127\.0\.0\.1|192\.0\.2\.\d+|198\.51\.100\.\d+|203\.0\.113\.\d+)$/, `${path.basename(f)}:${i + 1} has ${ip}`);
      }
    }
  }
});

// --- zuz-env, run for real against scratch files ----------------------------------------------------------------------------------
function envFixture(content, { mode = 0o600, dirMode = 0o700 } = {}) {
  const home = tmp('zuz-env-home-');
  const dir = path.join(home, '.config', 'zuz');
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, dirMode);
  const file = path.join(dir, 'sandbox.env');
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
  return { home, dir, file };
}
function zuz(fx, args = ['--', 'node', '-e', 'process.exit(0)'], file = fx.file) {
  return spawnSync('bash', [helperPath, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: fx.home, ZUZ_ENV_FILE: file },
    cwd: fx.home,
  });
}
const showChild = ['--', 'node', '-e', "process.stdout.write(JSON.stringify([process.env.CROWDED_SANDBOX_TOKEN ?? null, 'CROWDED_SANDBOX_CHAPTER_ID' in process.env]))"];
const GOOD = 'CROWDED_SANDBOX_TOKEN=tok-test-value\nCROWDED_SANDBOX_CHAPTER_ID=\n';

test('zuz-env: a file with the wrong mode, a symlink or a group-writable directory is refused and runs nothing', () => {
  const marker = (fx) => path.join(fx.home, 'ran');
  const probe = (fx) => ['--', 'touch', marker(fx)];
  const check = (name, fx, file) => {
    const r = zuz(fx, probe(fx), file);
    assert.equal(r.status, 1, `${name}: exit 1, got ${r.status}`);
    assert.ok(!fs.existsSync(marker(fx)), `${name}: no command ran`);
    assert.doesNotMatch(r.stdout + r.stderr, /tok-test-value/, `${name}: no value printed`);
    assert.match(r.stderr, /^zuz-env: /);
  };
  for (const mode of [0o644, 0o640, 0o400, 0o660, 0o700]) check(`mode ${mode.toString(8)}`, envFixture(GOOD, { mode }));
  const fx = envFixture(GOOD);
  const link = path.join(fx.dir, 'link.env');
  fs.symlinkSync(fx.file, link);
  check('symlink', fx, link);
  check('group-writable directory', envFixture(GOOD, { dirMode: 0o770 }));
  const missing = envFixture(GOOD);
  check('missing file', missing, path.join(missing.dir, 'nope.env'));
  const asDir = envFixture(GOOD);
  check('not a regular file', asDir, asDir.dir);
});

test('zuz-env: a mode-600 file reaches the child, an empty value does not, and the counts are printed', () => {
  const fx = envFixture(GOOD);
  const r = zuz(fx, showChild);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), ['tok-test-value', false]);
  assert.match(r.stderr, /zuz-env: 1 set, 1 empty/);
  assert.doesNotMatch(r.stdout + r.stderr, /tok-test-value.*tok-test-value/s);
  assert.doesNotMatch(r.stderr, /tok-test-value/);
});

test('zuz-env: a line is never evaluated, and a value is taken verbatim', () => {
  const fx = envFixture('X=$(touch pwned)\nY=`touch pwned2`\nZ=a b "c" $HOME\n# a comment\n\n');
  const r = zuz(fx, ['--', 'node', '-e', "process.stdout.write([process.env.X, process.env.Y, process.env.Z].join('|'))"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '$(touch pwned)|`touch pwned2`|a b "c" $HOME');
  assert.ok(!fs.existsSync(path.join(fx.home, 'pwned')) && !fs.existsSync(path.join(fx.home, 'pwned2')));
  assert.ok(!fs.existsSync(path.join(process.cwd(), 'pwned')));
});

test('zuz-env: a malformed line is refused with its line number only', () => {
  for (const bad of ['lower=case', '1BAD=x', 'NOEQUALS', 'export A=b', ' A=b', 'A B=c', `${'A'.repeat(65)}=x`]) {
    const fx = envFixture(`# ok\nCROWDED_SANDBOX_TOKEN=\n${bad}\n`);
    const r = zuz(fx, ['--', 'touch', path.join(fx.home, 'ran')]);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /line 3\b/, bad);
    assert.ok(!r.stderr.includes(bad.trim()), `the line is not echoed: ${bad}`);
    assert.ok(!fs.existsSync(path.join(fx.home, 'ran')));
  }
});

test('zuz-env: production names and a non-sandbox base URL are refused; the sandbox URL is accepted', () => {
  const refused = [
    'CROWDED_API_TOKEN=prod-value-1',
    'CROWDED_WEBHOOK_SECRET=prod-value-2',
    'CROWDED_MEMBER_HMAC_KEY=prod-value-3',
    'AWS_ACCESS_KEY_ID=prod-value-4',
    'AWS_SECRET_ACCESS_KEY=prod-value-5',
    'AWS_SESSION_TOKEN=prod-value-6',
    'CROWDED_BASE_URL=https://api.crowdedfinance.com/api/v1',
    'CROWDED_BASE_URL=https://sandbox-api.crowdedfinance.com/api/v1//',
    'CROWDED_BASE_URL=http://sandbox-api.crowdedfinance.com/api/v1',
    'CROWDED_BASE_URL=HTTPS://sandbox-api.crowdedfinance.com/api/v1',
    'CROWDED_BASE_URL=https://SANDBOX-API.crowdedfinance.com/api/v1',
    'CROWDED_BASE_URL=https://sandbox-api.crowdedfinance.com.evil.com/api/v1',
    'CROWDED_BASE_URL=https://user@sandbox-api.crowdedfinance.com/api/v1',
  ];
  for (const line of refused) {
    const fx = envFixture(`${line}\n`);
    const r = zuz(fx, ['--', 'touch', path.join(fx.home, 'ran')]);
    assert.equal(r.status, 1, line);
    assert.doesNotMatch(r.stdout + r.stderr, /prod-value|api\.crowdedfinance\.com/, `no value printed: ${line}`);
    assert.ok(!fs.existsSync(path.join(fx.home, 'ran')));
  }
  for (const url of ['https://sandbox-api.crowdedfinance.com/api/v1', 'https://sandbox-api.crowdedfinance.com/api/v1/']) {
    const fx = envFixture(`CROWDED_BASE_URL=${url}\n`);
    assert.equal(zuz(fx).status, 0, url);
  }
  // An empty production name is not a refusal: it is just not exported.
  const fx = envFixture('CROWDED_API_TOKEN=\nAWS_SECRET_ACCESS_KEY=\n');
  assert.equal(zuz(fx).status, 0);
});

test('zuz-env: with no command it starts an interactive bash, and takes no other argument', () => {
  assert.match(helperCode, /exec bash/);
  assert.match(helperCode, /exec "\$@"/);
  assert.doesNotMatch(helperCode, /exec env|\benv\s+"?\$/, 'no value ever sits on argv');
  assert.doesNotMatch(helperCode, /\bsource\b|(^|[\s;&|])\. |\beval\b/, 'the file is never sourced');
  assert.doesNotMatch(helperCode, /bashrc|profile/);
  const fx = envFixture(GOOD);
  const r = zuz(fx, ['--token', 'x']);
  assert.equal(r.status, 2);
  const bare = spawnSync('bash', [helperPath], {
    encoding: 'utf8',
    input: 'printf %s "$CROWDED_SANDBOX_TOKEN"\nexit\n',
    env: { PATH: process.env.PATH, HOME: fx.home, ZUZ_ENV_FILE: fx.file },
  });
  assert.equal(bare.status, 0, bare.stderr);
  assert.equal(bare.stdout, 'tok-test-value');
});

test('zuz-env: a file owned by another user is refused (runs only as root)', (t) => {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    t.skip('needs root to chown to another uid');
    return;
  }
  const fx = envFixture(GOOD);
  fs.chownSync(fx.file, 12345, 12345);
  const r = zuz(fx, ['--', 'touch', path.join(fx.home, 'ran')]);
  assert.equal(r.status, 1);
  assert.ok(!fs.existsSync(path.join(fx.home, 'ran')));
});

test('the owner guide says what the card requires', () => {
  const g = fs.readFileSync(guidePath, 'utf8');
  for (const w of ['us-east-1', 't3.large', '60 GB', 'gp3', 'Elastic IP', 'security group', '/32', 'instance profile', 't3.xlarge']) {
    assert.ok(g.includes(w), `names ${w}`);
  }
  assert.match(g, /estimate/i);
  assert.match(g, /never (an? )?(Actions |GitHub Actions )?runner|never registered as/i);
  assert.match(g, /T-1585/);
  assert.match(g, /public repository/i);
  assert.match(g, /never production/i);
  assert.match(g, /CROWDED_CARD_PROBE=1 zuz-env -- node tools\/crowded-card-probe\.mjs/);
  assert.match(g, /SANDBOX_CONTRACTS=1 zuz-env -- pnpm --filter @zuz\/adapters exec vitest run src\/sandbox\.contract\.test\.ts -t "Crowded ACH shape sandbox"/);
  assert.match(g, /zuz-env -- node tools\/crowded-card-probe\.mjs --check/);
  assert.match(g, /sudo bash setup\.sh --pubkey <file> --ssh-from </);
});

test('setup.sh refuses a symlink at any path it writes, writes nothing and never chowns the target', () => {
  const dir = tmp('zuz-devbox-keys-');
  const ed = makeKey(dir, 'k');
  const args = ['--pubkey', ed, '--ssh-from', '203.0.113.7/32'];
  const paths = ['.ssh/authorized_keys', '.ssh', '.config', '.config/zuz', '.config/zuz/sandbox.env'];
  for (const rel of paths) {
    const m = stubMachine();
    const home = path.join(m.dir, 'home-dev');
    const target = path.join(m.dir, 'target');
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(home, '.config', 'zuz'), { recursive: true });
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'canary'), 'keep');
    const at = path.join(home, rel);
    fs.rmSync(at, { recursive: true, force: true });
    fs.symlinkSync(target, at);
    const m2 = { ...m, devHome: home };
    const r = runSetup(args, m2);
    assert.equal(r.status, 2, `${rel}: exit 2, got ${r.status} ${r.stderr}`);
    assert.equal(r.calls, '', `${rel}: no call (so no chown, install or apt-get), got ${r.calls}`);
    assert.deepEqual(fs.readdirSync(target), ['canary'], `${rel}: the target is untouched`);
  }
});

test('--ssh-from accepts /16, /48, a host address and an address with no mask (the run then stops at the root check)', () => {
  const dir = tmp('zuz-devbox-keys-');
  const ed = makeKey(dir, 'k');
  for (const from of ['203.0.113.0/16', '203.0.113.7', '203.0.113.7/32', '2001:db8::/48', '2001:db8::7/128', '2001:db8::7']) {
    const m = stubMachine({ uid: '1000' });
    const r = runSetup(['--pubkey', ed, '--ssh-from', from], m);
    assert.equal(r.status, 1, `${from}: got ${r.status} ${r.stderr}`);
  }
});

test('zuz-env: inherited production names and an inherited base URL do not reach the child; values are not on argv', () => {
  const fx = envFixture(GOOD);
  const r = spawnSync('bash', [helperPath, '--', 'node', '-e', "process.stdout.write(JSON.stringify(['CROWDED_API_TOKEN','AWS_SECRET_ACCESS_KEY','CROWDED_BASE_URL','CROWDED_SANDBOX_TOKEN'].map((k) => process.env[k] ?? null)))"], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: fx.home, ZUZ_ENV_FILE: fx.file, CROWDED_API_TOKEN: 'inherited-1', AWS_SECRET_ACCESS_KEY: 'inherited-2', CROWDED_BASE_URL: 'https://api.crowdedfinance.com/api/v1' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [null, null, null, 'tok-test-value']);
  const keep = envFixture('CROWDED_BASE_URL=https://sandbox-api.crowdedfinance.com/api/v1\n');
  const k = spawnSync('bash', [helperPath, '--', 'node', '-e', 'process.stdout.write(process.env.CROWDED_BASE_URL ?? "")'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: keep.home, ZUZ_ENV_FILE: keep.file },
  });
  assert.equal(k.stdout, 'https://sandbox-api.crowdedfinance.com/api/v1');
});

test('setup.sh removes the sshd drop-in when sshd -t fails, and checks the key with ssh-keygen when it exists', () => {
  assert.match(code, /sshd -t \|\| \{[^}]*rm -f "\$DROPIN"/);
  assert.match(code, /command -v ssh-keygen[^\n]*\n?[^\n]*ssh-keygen -lf/);
  assert.match(code, /\[ ! -L "\$p" \]/);
});

test('dev-home writes run as dev through runuser, no root-side install or chown touches a dev path, and ufw is always re-enabled', () => {
  assert.doesNotMatch(code, /\/dev\/stdin/, 'dev cannot re-open root\'s pipe');
  assert.match(code, /as_dev_write\(\) \{ runuser -u "\$DEV_USER" -- sh -c 'umask 077; cat >"\$1"/);
  assert.match(code, /Status: inactive[^\n]*; then ufw --force enable/, 'an inactive ufw is enabled before the old rule is looked for');
  assert.match(code, /as_dev\(\) \{ runuser -u "\$DEV_USER" -- "\$@"; \}/);
  for (const l of code.split('\n')) {
    if (/DEV_HOME|AUTH_KEYS|ENV_FILE/.test(l) && /\b(install|chown|chmod|mkdir|cat >|tee|ln|cp|mv)\b/.test(l) && !/^\s*#/.test(l)) {
      assert.match(l, /as_dev(_write)? /, `a dev path is written as dev: ${l}`);
    }
  }
  assert.doesNotMatch(code, /\bchown\b/);
  assert.match(code, /^ufw --force enable >\/dev\/null$/m, 'ufw is turned on by every run, not inside a condition');
});
