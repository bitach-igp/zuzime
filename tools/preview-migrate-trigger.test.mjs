// T-1566: null_resource.migrate (T-1556) no longer re-runs the migration task on every api/worker image tag.
// The migrate task runs the RELEASE's zuz/migrate image (a task definition read by family, not the PR's own image), so the api/worker tag
// says nothing about what it would do: the same image against the same database applies the same, already applied, migrations. What can
// change its outcome is (1) the database (a new or replaced one is empty), (2) the content the migrate image ships (db/ and its Dockerfile),
// (3) the task's own wiring (cluster, subnets, group, role, family). The image DIGEST is no trigger: release.yml labels each image with its
// commit (org.opencontainers.image.revision), so the digest changes on every release whatever the content, and a digest trigger re-runs
// about as often as the tag did. The content is hashed from the checkout by Terraform itself (fileset and filesha256, no workflow variable).
// These tests read the sources (Terraform is not installed where the card was written); infra/terraform/tests/preview-standing.tftest.hcl
// pins the same triggers on a mocked plan.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(REPO, p), 'utf8');
const stripComments = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

function block(hcl, head) {
  const start = hcl.indexOf(head);
  assert.notEqual(start, -1, `missing ${head}`);
  return hcl.slice(start, hcl.indexOf('\n}\n', start) + 2);
}
const migrate = () => stripComments(block(read('infra/preview/main.tf'), 'resource "null_resource" "migrate" {'));
const triggersOf = (b) => /triggers = \{([\s\S]*?)\n {2}\}/.exec(b)?.[1] ?? '';
const triggerKeys = (b) => [...triggersOf(b).matchAll(/^\s*([a-z_]+)\s*=/gm)].map((m) => m[1]);

test('the migration does not re-run on an api/worker image tag: no trigger reads var.image_tag, and there is no image_tag key', () => {
  const b = migrate();
  assert.doesNotMatch(triggersOf(b), /image_tag/, 'the api/worker tag is not what the migrate task runs');
  assert.doesNotMatch(b, /var\.image_tag/);
  assert.ok(!triggerKeys(b).includes('image_tag'));
  // the tag still reaches the services: only the migration stopped following it
  const tf = stripComments(read('infra/preview/main.tf'));
  assert.match(tf, /\/api:\$\{var\.image_tag\}/);
  assert.match(tf, /\/worker:\$\{var\.image_tag\}/);
});

test('no trigger is a clock, a random value or an unstable id: every one is a function of the database, the task wiring or the shipped content', () => {
  const b = migrate();
  assert.doesNotMatch(b, /timestamp\(|uuid\(|plantimestamp\(|random_|\bnonce\b/);
  assert.deepEqual(
    triggerKeys(b).sort(),
    ['cluster', 'db_content', 'database_id', 'db_name', 'region', 'role_arn', 'security_group', 'subnets', 'task_definition'].sort(),
  );
});

test('a replaced or new database is migrated: the trigger carries the id of whichever database resource the plan has (first apply and a recreated database)', () => {
  const b = migrate();
  assert.match(triggersOf(b), /database_id\s*=\s*one\(concat\(null_resource\.database\[\*\]\.id, null_resource\.standing_database\[\*\]\.id\)\)/);
  assert.match(triggersOf(b), /db_name\s*=\s*local\.db_name/, 'a different database name re-runs it');
});

test('the migrate task definition is still read by family, so the trigger cannot depend on a revision the preview cannot see', () => {
  // The family is stable across releases: a change of the migrate image is NOT visible to this stack as a trigger (and cannot be: the
  // digest changes with every release). That is why the content hash exists; if someone exports a revision or digest, this test is the
  // place to decide again and the README paragraph "When" must change with it.
  const b = migrate();
  assert.match(triggersOf(b), /task_definition\s*=\s*local\.cfg\.migrate_task_definition/);
  assert.doesNotMatch(stripComments(read('infra/preview/main.tf')), /data "aws_ecs_task_definition"/);
});

test('db_content hashes everything the migrate image ships, computed by Terraform from the checkout (fileset + filesha256, sorted, paths included)', () => {
  const tf = stripComments(read('infra/preview/main.tf'));
  assert.match(triggersOf(migrate()), /db_content\s*=\s*local\.migrate_content_hash/);
  const files = /^\s*migrate_content_files\s*=\s*(.*)$/m.exec(tf)?.[1];
  const hash = /^\s*migrate_content_hash\s*=\s*(.*)$/m.exec(tf)?.[1];
  assert.ok(files && hash, 'local.migrate_content_files and local.migrate_content_hash are single-line locals');
  assert.match(hash, /local\.migrate_content_files/);
  const expr = `${files}\n${hash}`;
  assert.match(expr, /sha256\(/);
  assert.match(expr, /sort\(fileset\(/);
  assert.match(expr, /filesha256\(/);
  // every COPY source of tools/migrate/Dockerfile (not a --from stage) is hashed, and so is the Dockerfile itself
  const docker = read('tools/migrate/Dockerfile');
  // every non-stage COPY line is parsed, and a line this parser cannot read (several sources, JSON form, a continuation, a heredoc) fails loudly
  // instead of being skipped: a missed COPY source would leave the hash blind to content the image ships.
  const sources = [];
  for (const line of docker.split('\n').filter((l) => /^\s*COPY\b/i.test(l))) {
    const parts = line.trim().split(/\s+/).slice(1);
    const flags = parts.filter((x) => x.startsWith('--'));
    const args = parts.filter((x) => !x.startsWith('--'));
    assert.ok(!line.trimEnd().endsWith('\\') && !line.includes('<<') && !line.includes('['), `COPY line this test cannot read, extend it: ${line}`);
    assert.ok(args.length >= 2, `COPY line without a source and a destination: ${line}`);
    if (flags.some((f) => f.startsWith('--from='))) continue;
    for (const src of args.slice(0, -1)) sources.push(src.replace(/\/$/, ''));
  }
  assert.ok(sources.includes('db'), `the Dockerfile copies db: ${sources}`);
  for (const s of sources) assert.ok(expr.includes(`/${s}"`) || expr.includes(`"${s}/`) || expr.includes(`${s}/`) || expr.includes(`../../${s}`), `the hash must cover COPY source ${s}`);
  assert.match(expr, /tools\/migrate\/Dockerfile/, 'the Dockerfile is part of the content (atlas version, base image)');
  assert.doesNotMatch(expr, /\.git\b|node_modules|\*\.md|\.test\./, 'nothing is excluded: a superset only costs an extra, harmless run');
});

test('the hash covers files, not just names: a changed migration, atlas.sum or prepare.mjs changes it; a renamed file does too', () => {
  // Model of the expression, run on temporary content: this is the property the expression must have, written as the same recipe.
  const recipe = (files) => JSON.stringify([...files.keys()].sort().map((k) => `${k}:${files.get(k)}`));
  const base = new Map([['db/migrations/ledger/0001.sql', 'a'], ['db/migrations/ledger/atlas.sum', 'h1'], ['db/prepare.mjs', 'p'], ['tools/migrate/Dockerfile', 'd']]);
  const changed = (k, v) => new Map(base).set(k, v);
  assert.notEqual(recipe(base), recipe(changed('db/migrations/ledger/0001.sql', 'b')));
  assert.notEqual(recipe(base), recipe(changed('db/migrations/ledger/atlas.sum', 'h2')));
  assert.notEqual(recipe(base), recipe(changed('db/prepare.mjs', 'q')));
  const renamed = new Map(base); renamed.delete('db/prepare.mjs'); renamed.set('db/prepare2.mjs', 'p');
  assert.notEqual(recipe(base), recipe(renamed));
  const reordered = new Map([...base].reverse());
  assert.equal(recipe(base), recipe(reordered), 'file order does not matter (sorted)');
  const tf = stripComments(read('infra/preview/main.tf'));
  assert.match(tf, /"db\/\$\{f\}:\$\{filesha256\(/, 'the recipe in main.tf puts the path and the file hash in each line');
  assert.match(tf, /^ {2}migrate_content_hash {2}= /m, 'terraform fmt: the two consecutive locals have their equals signs aligned');
});

test('the migration keeps every T-1556 guard: its own resource, after the database, no destroy path, services wait for it', () => {
  const b = migrate();
  assert.doesNotMatch(b, /\bcount\s*=/);
  assert.doesNotMatch(b, /when\s*=\s*destroy|prevent_destroy|ignore_changes/);
  assert.match(b, /preview-db\.sh migrate/);
  assert.match(b, /depends_on\s*=\s*\[null_resource\.database, null_resource\.standing_database\]/);
  const tf = stripComments(read('infra/preview/main.tf'));
  for (const name of ['api', 'worker']) {
    const m = block(tf, `module "${name}" {`);
    assert.match(m, /depends_on\s*=\s*\[null_resource\.database, null_resource\.standing_database, null_resource\.migrate\]/, name);
  }
});

// ---- the lever, and what the workflows pass ------------------------------------------------------------------------------------

const appYml = () => read('.github/workflows/preview-app.yml');

test('neither workflow passes anything migration-related to Terraform: the hash is computed in the stack, the tag only names the api/worker images', () => {
  for (const f of ['.github/workflows/preview-app.yml', '.github/workflows/preview.yml']) {
    const y = stripComments(read(f));
    const applies = [...y.matchAll(/terraform apply[\s\S]*?(?=\n\s*- name:|\n\s*#|$)/g)].map((m) => m[0]);
    assert.ok(applies.length >= 1, f);
    for (const a of applies) {
      assert.match(a, /-var "image_tag=\$\{IMAGE_TAG\}"/, `${f}: the tag still goes in`);
      assert.doesNotMatch(a, /-var "[a-z_]*(migrat|digest|hash)[a-z_]*=/i, `${f}: no migration variable`);
    }
  }
});

test('preview-app.yml has a by-hand lever: workflow_dispatch input remigrate (boolean, default false) adds -replace=null_resource.migrate, and a push never does', () => {
  const y = appYml();
  assert.match(y, /workflow_dispatch:\s*\n\s+inputs:\s*\n\s+remigrate:\s*\n\s+description:[^\n]*\n\s+type: boolean\s*\n\s+default: false/);
  const apply = y.slice(y.indexOf('name: Terraform apply'), y.indexOf('name: Read preview URL'));
  assert.match(apply, /REMIGRATE: \$\{\{ inputs\.remigrate \}\}/, 'the input reaches the script through the environment, not by interpolation into the script');
  assert.match(apply, /-replace=null_resource\.migrate/);
  assert.match(apply, /if \[ "\$\{REMIGRATE:-false\}" = "true" \]/);
  assert.doesNotMatch(stripComments(apply).replace(/if \[ "\$\{REMIGRATE:-false\}" = "true" \][\s\S]*?\bfi\b/, ''), /-replace/, 'the flag is only inside the guarded branch');
  assert.doesNotMatch(apply, /-target|destroy/, 'the lever replaces one resource, it destroys nothing');
});

test('the lever runs for real in bash: -replace only when REMIGRATE=true, never on a push (empty input), and the other arguments are untouched', () => {
  const y = appYml();
  const step = y.slice(y.indexOf('name: Terraform apply'), y.indexOf('name: Read preview URL'));
  const script = /run: \|\n((?:\s{10}.*\n|\n)+)/.exec(step)?.[1];
  assert.ok(script, 'the apply step has a run block');
  const run = (remigrate) => {
    const dir = mkdtempSync(join(tmpdir(), 'preview-lever-'));
    try {
      writeFileSync(join(dir, 'terraform'), '#!/bin/bash\nprintf "%s\\n" "$@" > "$OUT"\n');
      chmodSync(join(dir, 'terraform'), 0o755);
      const out = join(dir, 'args');
      const env = { PATH: `${dir}:/usr/bin:/bin`, OUT: out, IMAGE_TAG: 'standing-abc', ...(remigrate === undefined ? {} : { REMIGRATE: remigrate }) };
      const r = spawnSync('/bin/bash', ['-e', '-c', script.replace(/\$\{\{ vars\.[A-Z_]+ \}\}/g, 'x')], { env, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return readFileSync(out, 'utf8').split('\n').filter(Boolean);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  for (const v of [undefined, '', 'false', 'true ', 'TRUE', '1']) {
    const args = run(v);
    assert.ok(!args.some((a) => a.startsWith('-replace')), `REMIGRATE=${JSON.stringify(v)} must not replace`);
    assert.ok(args.includes('apply') && args.includes('-auto-approve') && args.includes('standing=true') && args.includes('image_tag=standing-abc'), args.join(' '));
  }
  const on = run('true');
  assert.ok(on.includes('-replace=null_resource.migrate'));
  assert.ok(on.includes('apply') && on.includes('image_tag=standing-abc'));
});

// ---- docs and cards ------------------------------------------------------------------------------------------------------------

test('the README says when the migration runs (content, database, wiring, lever), that the tag is not a trigger, and the one lag it accepts', () => {
  const r = read('infra/preview/README.md');
  const when = /\*\*When[^*]*\*\*([\s\S]*?)\n- \*\*Which migrations/.exec(r)?.[1] ?? '';
  assert.ok(when, 'the "When" bullet exists');
  assert.doesNotMatch(when, /image tag is a trigger/);
  assert.match(when, /not.{0,40}(api|worker).{0,40}tag|tag.{0,60}not a trigger/is);
  assert.match(when, /db\/|content hash/i);
  assert.match(when, /remigrate/);
  assert.match(when, /digest/i, 'it says why the image digest is not the trigger');
  assert.match(when, /lag|behind|newer than the last release/i, 'it names the lag');
  const plans = /\*\*Plans\.\*\*([\s\S]*?)\n- \*\*Access/.exec(r)?.[1] ?? '';
  assert.doesNotMatch(plans, /replaced on every image tag/);
  assert.match(plans, /migrate/);
});

test('docs/setup says it too, and T-1556 gets an amendment sentence instead of a rewrite', () => {
  const t = read('specs/tasks/T-1556.md');
  assert.match(t, /Amended by T-1566 \(2026-12-15\)/);
  assert.match(t, /the image tag as a trigger/, 'the original text is kept as written');
  assert.match(t, /Amended by T-1565 \(2026-12-15\)/, 'the earlier amendment stays');
  assert.match(read('docs/setup/release.md'), /T-1566/);
});

test('card T-1566 exists in the index and the log; its REQ line has no dependency word (the card graph reads "after")', () => {
  const card = read('specs/tasks/T-1566.md');
  const reqLine = /^REQ:.*$/m.exec(card)?.[0] ?? '';
  assert.ok(reqLine.length > 0);
  assert.doesNotMatch(reqLine, /\bafter\b/i);
  assert.match(card, /^# T-1566 \[SETUP\]/);
  assert.match(read('specs/tasks/README.md'), /\| \[T-1566\]\(T-1566\.md\) \| SETUP \|/);
  assert.match(read('docs/ops/autopilot-log.md'), /\| T-1566 \|/);
  const files = /^Files:\s*(.*)$/m.exec(card)?.[1] ?? '';
  for (const f of ['infra/preview/main.tf', '.github/workflows/preview-app.yml', 'tools/preview-migrate-trigger.test.mjs', 'specs/tasks/T-1566.md']) assert.ok(files.includes(f), f);
  assert.ok(readdirSync(join(REPO, 'tools')).includes('preview-migrate-trigger.test.mjs'));
});

// ---- the warning on a push that touches the migration set (fix round 1) --------------------------------------------------------

const pushStep = () => {
  const y = read('.github/workflows/preview-app.yml');
  const start = y.indexOf('- name: Warn when this push changes the migration set');
  assert.notEqual(start, -1, 'a step "Warn when this push changes the migration set"');
  return y.slice(start, y.indexOf('\n      # apply only', start) === -1 ? y.indexOf('- name: Terraform apply') : y.indexOf('\n      # apply only', start));
};

function runWarn({ before, diffOut = '', diffRc = '0', fetchRc = '0' }) {
  const dir = mkdtempSync(join(tmpdir(), 'preview-warn-'));
  try {
    const log = join(dir, 'git.log');
    const summary = join(dir, 'summary.md');
    writeFileSync(join(dir, 'git'), `#!/bin/bash
echo "$*" >> '${log}'
case "$1" in
  fetch) exit "\${GIT_FETCH_RC:-0}" ;;
  diff) printf '%s' "\${GIT_DIFF_OUT:-}"; exit "\${GIT_DIFF_RC:-0}" ;;
  *) echo "stub git: unexpected $*" >&2; exit 97 ;;
esac
`);
    chmodSync(join(dir, 'git'), 0o755);
    const script = /run: \|\n((?:\s{10}.*\n|\n)+)/.exec(pushStep())?.[1];
    assert.ok(script, 'the step has a run block');
    const env = { PATH: `${dir}:/usr/bin:/bin`, GITHUB_SHA: 'b'.repeat(40), GITHUB_STEP_SUMMARY: summary, BEFORE_SHA: before, GIT_DIFF_OUT: diffOut, GIT_DIFF_RC: diffRc, GIT_FETCH_RC: fetchRc };
    const r = spawnSync('/bin/bash', ['-e', '-c', script], { env, encoding: 'utf8' });
    return { ...r, git: existsSync(log) ? readFileSync(log, 'utf8') : '', summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const BEFORE = 'a'.repeat(40);

test('push step: only on a push, before the apply, and the sha reaches the script through the environment', () => {
  const y = read('.github/workflows/preview-app.yml');
  const step = pushStep();
  assert.match(step, /if: github\.event_name == 'push'/);
  assert.match(step, /BEFORE_SHA: \$\{\{ github\.event\.before \}\}/);
  assert.ok(y.indexOf('Warn when this push changes the migration set') < y.indexOf('name: Terraform apply'));
});

test('a push that touched db/ or the migrate Dockerfile warns (::warning:: and a job-summary line) and tells the operator to run remigrate', () => {
  const r = runWarn({ before: BEFORE, diffOut: 'db/migrations/ledger/0058_x.sql\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^::warning::.*remigrate.*released|^::warning::.*remigrate/m);
  assert.match(r.stdout, /deployed to staging/);
  assert.match(r.summary, /remigrate/);
  assert.match(r.git, new RegExp(`diff --name-only ${BEFORE} ${'b'.repeat(40)} -- db tools/migrate/Dockerfile`), 'the whole push (before to sha) is compared, limited to what the image ships');
});

test('a push that touched nothing the migrate image ships does not warn', () => {
  const r = runWarn({ before: BEFORE, diffOut: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /::warning::/);
  assert.equal(r.summary, '');
});

test('an all-zero before (a first push, a new branch) cannot be diffed: it warns and does not error, without calling git diff', () => {
  const r = runWarn({ before: '0'.repeat(40) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning::.*remigrate/);
  assert.match(r.summary, /remigrate/);
  assert.doesNotMatch(r.git, /diff/);
});

test('failing open: an empty before, a before commit a shallow checkout cannot fetch, or a failed diff all warn and exit 0', () => {
  for (const c of [{ before: '' }, { before: BEFORE, fetchRc: '1', diffRc: '128' }, { before: BEFORE, diffRc: '128' }]) {
    const r = runWarn(c);
    assert.equal(r.status, 0, JSON.stringify(c) + r.stderr);
    assert.match(r.stdout, /::warning::.*remigrate/, JSON.stringify(c));
  }
  const fetchFailedButDiffWorks = runWarn({ before: BEFORE, fetchRc: '1', diffOut: '' });
  assert.equal(fetchFailedButDiffWorks.status, 0);
  assert.doesNotMatch(fetchFailedButDiffWorks.stdout, /::warning::/, 'a failed fetch alone is not a reason to warn when the diff answered');
});

test('the wait step, when the api never answers, names the remedy: remigrate once the release has deployed', () => {
  const y = read('.github/workflows/preview-app.yml');
  const wait = y.slice(y.indexOf('name: Wait for the api to answer'));
  assert.match(wait, /remigrate/);
  assert.match(wait, /deployed to staging/);
  assert.match(wait, /never became healthy at \$url" >&2\n\s*exit 1/, 'the original message and exit stay as T-1565 pinned them');
});

test('the card keeps the stated limits: Terraform not run locally and CI runs it, and the owner decision under "Not in this card"', () => {
  const card = read('specs/tasks/T-1566.md');
  assert.match(card, /terraform fmt.{0,80}validate.{0,120}terraform test.{0,200}NOT run|NOT run.{0,300}terraform validate \+ test/is);
  assert.match(card, /terraform validate \+ test/);
  assert.match(card, /## Not in this card/);
  assert.match(card, /dispatch(es|ing)? `?preview-app`? with `?remigrate/i);
});
