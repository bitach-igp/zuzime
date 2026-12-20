// T-1715: the runbook for the metric `auth.otp_ceiling_refused` (RUN-16) exists in the runbook format, its index row and its
// "Read, not paged" row exist, the metric name is the one in `contracts/runtime-config/metrics.json`, no alarm and no row of the
// "Alerts that page" table names RUN-16, and every flag and setting the runbook cites exists in the repository.
// Node only: `node --test tools/runbook-otp-ceiling-doc.test.mjs`. It reads files and nothing else.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(ROOT + p, 'utf8');

const METRIC = 'auth.otp_ceiling_refused';
const RUN_FILE = 'docs/runbooks/RUN-16-otp-ceiling-refused.md';
const README = 'docs/runbooks/README.md';

// The text of one "## " section of a markdown file, heading excluded, up to the next "## " heading.
const section = (text, title) => {
  const m = new RegExp(`^## ${title}\\s*$`, 'm').exec(text);
  assert.ok(m, `no "## ${title}" section`);
  const rest = text.slice(m.index + m[0].length);
  const end = rest.search(/^## /m);
  return end < 0 ? rest : rest.slice(0, end);
};

const tableRows = (text) =>
  text
    .split('\n')
    .filter((l) => l.startsWith('|'))
    .map((l) => l.split('|').slice(1, -1).map((c) => c.trim()))
    .filter((cells) => cells.length > 0 && !cells.every((c) => /^-+$/.test(c)));

test('RUN-16 file exists with the runbook sections and header lines', () => {
  assert.ok(existsSync(ROOT + RUN_FILE), 'the RUN-16 file is missing');
  const t = read(RUN_FILE);
  assert.match(t, /^# RUN-16 \S/m);
  assert.match(t, /^Owner: .+Severity: SEV[123] .*Last tested: /m);
  assert.match(t, /^Alert: /m);
  assert.match(t, /^Related: /m);
  for (const h of ['First five minutes', 'Resolution path', 'Member message', 'Verify it is over']) {
    assert.ok(new RegExp(`^## ${h}\\s*$`, 'm').test(t), `no "## ${h}" section`);
  }
  assert.ok(section(t, 'First five minutes').trim().length > 0);
  assert.match(section(t, 'Member message'), /Channel: /);
});

test('RUN-16 says what the refusal is, that no alarm pages it, and names the metric', () => {
  const t = read(RUN_FILE);
  assert.ok(t.includes(`\`${METRIC}\``), 'the metric is not named');
  assert.match(t, /hourly ceiling/i);
  assert.match(t, /before any (SMS|text message|code) is sent|nothing is sent/i);
  assert.match(t, /no alarm|does not page|no page/i);
});

test('the metric name is the one in the runtime manifest, a Count with no dimension', () => {
  const manifest = JSON.parse(read('contracts/runtime-config/metrics.json'));
  const list = Array.isArray(manifest) ? manifest : (manifest.metrics ?? Object.values(manifest).find(Array.isArray));
  const entry = list.find((m) => m.name === METRIC);
  assert.ok(entry, 'the metric is not in metrics.json');
  assert.deepEqual(entry.dimensions, []);
  assert.ok(read('packages/domain/src/metrics.ts').includes(`'${METRIC}': { unit: 'Count', dimensions: [] }`));
});

test('the runbooks index has the RUN-16 row and the "Read, not paged" row', () => {
  const t = read(README);
  const rows = tableRows(t);
  const index = rows.find((c) => c[0].startsWith('[RUN-16 ') && c[0].includes('RUN-16-otp-ceiling-refused.md'));
  assert.ok(index, 'no RUN-16 index row');
  assert.equal(index.length, 5);
  assert.ok(index.every((c) => c.length > 0));
  const sec = section(t, 'Read, not paged');
  const head = tableRows(sec)[0];
  assert.deepEqual(head, ['Metric', 'When to look', 'RUN']);
  const row = tableRows(sec).find((c) => c[0] === `\`${METRIC}\``);
  assert.ok(row, 'the metric has no row in "Read, not paged"');
  assert.match(row[2], /RUN-16/);
  assert.match(sec, /no alarm/i);
  assert.ok(existsSync(ROOT + 'docs/runbooks/' + (/\(([^)]+)\)/.exec(index[0])?.[1] ?? 'missing')));
});

test('no row of "Alerts that page" names RUN-16, and no alarm source does', () => {
  const t = read(README);
  assert.ok(!/RUN-16/.test(section(t, 'Alerts that page')));
  const dir = 'infra/terraform/modules/alarms';
  for (const f of readdirSync(ROOT + dir).filter((n) => n.endsWith('.tf'))) {
    assert.ok(!/RUN-16/.test(read(`${dir}/${f}`)), `${f} names RUN-16`);
    assert.ok(!read(`${dir}/${f}`).includes(METRIC), `${f} alarms on the metric`);
  }
});

test('every flag, metric, copy key and setting RUN-16 cites exists', () => {
  const t = read(RUN_FILE);
  const flags = new Set(JSON.parse(read('config/flags.json')).map((f) => f.key));
  const notify = read('docs/setup/notify-aws.md');
  const config = read('apps/api/src/config.ts');
  const cited = [...t.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
  const errors = read('packages/domain/src/errors.ts');
  const settings = cited.filter((c) => /^[A-Z][A-Z0-9_]{3,}(=[\w-]+)?$/.test(c) && !new RegExp(`^\\s*${c}:`, "m").test(errors)).map((c) => c.split('=')[0]);
  assert.ok(settings.includes('AUTH_OTP_ALLOWED_PREFIXES'));
  assert.ok(settings.includes('AUTH_OTP_HOURLY_CEILING'));
  for (const s of new Set(settings)) {
    assert.ok(notify.includes(`\`${s}`) && config.includes(s), `setting ${s} is not in notify-aws.md and config.ts`);
  }
  const i18n = read('apps/mobile/src/i18n.ts');
  const dotted = cited.filter((c) => /^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9_]+)+$/.test(c) && !c.endsWith('.md') && !c.endsWith('.ts'));
  for (const d of new Set(dotted)) {
    assert.ok(flags.has(d) || d === METRIC || i18n.includes(`'${d}':`), `${d} is neither a flag in config/flags.json, the metric nor a mobile copy key`);
  }
  assert.ok(notify.includes('MonthlySpendLimit') || !t.includes('MonthlySpendLimit'));
});

test('the member line RUN-16 quotes is the app copy for an unavailable answer', () => {
  const i18n = read('apps/mobile/src/i18n.ts');
  const m = /'common\.error\.unavailable': '([^']+)'/.exec(i18n);
  assert.ok(m);
  assert.ok(read(RUN_FILE).includes(`"${m[1]}"`), 'the quoted member line differs from the app copy');
});

test('RUN-16 keeps the public-repository rules: no id, address, host or person, no statement of a missing control', () => {
  const t = read(RUN_FILE);
  assert.ok(!/\b\d{12}\b/.test(t));
  assert.ok(!/arn:aws/i.test(t));
  assert.ok(!/[\w.+-]+@[\w-]+\.\w+/.test(t));
  assert.ok(!/https?:\/\//.test(t));
  assert.ok(!/\+\d{6,}/.test(t));
  assert.ok(!/\b(missing|unverified|not verified|not yet verified|no control)\b/i.test(t));
});

test('RUN-16 states what the code does, not a wrong or invented fact', () => {
  const t = read(RUN_FILE);
  // sms-otp.ts stores the challenge first and removes it on a refusal; no SMS is sent.
  assert.ok(!/before a code is stored/i.test(t));
  assert.match(read('packages/adapters/src/auth-otp/sms-otp.ts'), /store\.create\(/);
  assert.ok(!/API request log|request log/i.test(t));
  // The ALB access log paths it names are the OpenAPI paths.
  const api = read('contracts/openapi.yaml');
  for (const p of ['/auth/otp', '/auth/otp/verify']) {
    assert.ok(t.includes(`\`${p}\``), `${p} is not named`);
    assert.ok(new RegExp(`^  ${p}:`, 'm').test(api), `${p} is not an OpenAPI path`);
  }
  // Public-repo wording: no owner decision in prose.
  for (const f of [RUN_FILE, README, 'specs/tasks/T-1715.md']) {
    assert.ok(!/Decision \(made\)|no alarm is owed|do not reopen/i.test(read(f)), `${f} states an owner decision`);
  }
});

test('RUN-16 cites the RUN the real ALB 5xx alarm names, and the alarm exists', () => {
  const t = read(RUN_FILE);
  const alarms = read('infra/terraform/modules/alarms/main.tf');
  assert.match(alarms, /alarm_name\s*=\s*"\$\{var\.name\}-alb-5xx-\$\{each\.key\}"/);
  assert.match(alarms, /threshold\s*=\s*10/);
  const runs = new Set();
  for (const env of ['staging', 'prod']) {
    const main = read(`infra/terraform/envs/${env}/main.tf`);
    for (const m of main.matchAll(/for k, m in module\.api : "api-\$\{k\}" => \{ load_balancer_arn[^}]*run = "(RUN-\d\d)"/g)) runs.add(m[1]);
  }
  assert.equal(runs.size, 1, `the api ALB alarm names ${[...runs]}`);
  const [run] = [...runs];
  assert.ok(new RegExp(`${run}`).test(t) && /alb-5xx-api/.test(t), 'RUN-16 does not say the 5xx alarm pages under ' + run);
  assert.ok(t.includes(`pages under ${run}`));
});

test('RUN-16 tells the reader to set only what the code reads and how it is wired', () => {
  const t = read(RUN_FILE);
  const config = read('apps/api/src/config.ts');
  const envs = [...t.matchAll(/`(AUTH_OTP_[A-Z_]+|PROVIDER_AUTH_OTP)/g)].map((m) => m[1]);
  assert.ok(envs.length > 0);
  for (const e of new Set(envs)) assert.ok(new RegExp(`^\\s*${e}:`, 'm').test(config), `${e} is not read by apps/api/src/config.ts`);
  // The Terraform environments pass none of these settings, so the runbook must not say to set one by hand or redeploy for it.
  for (const env of ['staging', 'prod']) {
    const main = read(`infra/terraform/envs/${env}/main.tf`);
    for (const e of new Set(envs)) assert.ok(!main.includes(e), `${env} wires ${e}: update the resolution path`);
  }
  assert.match(t, /Terraform/);
  assert.match(t, /card/);
  assert.ok(!/redeploy the API|in the API's environment to/i.test(t));
  assert.match(t, /members in a removed country cannot sign up or recover access/i);
  assert.ok(!/narrow `AUTH_OTP_ALLOWED_PREFIXES`/i.test(t));
});
