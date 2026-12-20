// T-0080: the push-to-main audit. A stubbed GitHub REST client drives tools/main-audit.mjs; the YAML checks read
// .github/workflows/main-audit.yml as text. Run by the root `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, URLSearchParams } from 'node:url';
import { runAudit, createClient, markerFor, pushMarkerFor } from './main-audit.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = 'acme/club';
const LOGIN = 'zuz-autopilot[bot]';
const sha = (c) => c.repeat(40);
const A = sha('a');
const HEAD = sha('b');
const BEFORE = sha('c');

/**
 * A stub REST client. `routes` maps a path (no query string) to a value or a function (query, path) => value; an array value is
 * sliced by `per_page` and `page`. A path that is not routed throws, like a REST error.
 */
function stub(routes = {}) {
  const posts = [];
  const gets = [];
  const find = (p) => {
    const [base, qs = ''] = p.split('?');
    const query = Object.fromEntries(new URLSearchParams(qs));
    if (!(base in routes)) throw new Error(`stub: no route for GET ${base}`);
    let v = routes[base];
    if (typeof v === 'function') v = v(query, base);
    if (Array.isArray(v) && query.per_page) {
      const n = Number(query.per_page);
      const page = Number(query.page ?? '1');
      v = v.slice((page - 1) * n, page * n);
    }
    return v;
  };
  return {
    posts,
    gets,
    async get(p) {
      gets.push(p);
      return find(p);
    },
    async post(p, body) {
      posts.push({ path: p, body });
      return { number: posts.length, html_url: `https://example.test/issues/${posts.length}` };
    },
  };
}

const pr = (over = {}) => ({ number: 7, merged_at: '2026-12-20T10:00:00Z', merge_commit_sha: A, base: { ref: 'main' }, head: { sha: HEAD }, ...over });
const status = (state, login = LOGIN, context = 'autopilot/review') => ({ context, state, creator: { login } });
const commit = (s, files = ['README.md'], parents = [sha('f')]) => ({ sha: s, parents: parents.map((p) => ({ sha: p })), files: files.map((filename) => ({ filename })) });

/** Routes for one commit `s` that arrived through `prs`, whose head carries `statuses`. */
function commitRoutes(s, prs, statuses, files) {
  return {
    [`/repos/${REPO}/commits/${s}`]: commit(s, files),
    [`/repos/${REPO}/commits/${s}/pulls`]: prs,
    ...(prs[0] ? { [`/repos/${REPO}/commits/${prs[0].head.sha}/statuses`]: statuses } : {}),
  };
}

const pushEvent = (over = {}) => ({ eventName: 'push', event: { before: BEFORE, after: A, forced: false, ...over } });
const compareRoute = (status = 'ahead', commits = [commit(A, ['README.md'], [BEFORE])]) => ({
  [`/repos/${REPO}/compare/${BEFORE}...${A}`]: { status, commits },
});
const issuesRoute = (issues = []) => ({ [`/repos/${REPO}/issues`]: issues });

function audit(routes, opts = {}) {
  const client = stub({ ...issuesRoute(), ...routes });
  const p = runAudit({ client, repo: REPO, reviewLogin: LOGIN, ...pushEvent(), ...opts });
  return p.then((r) => ({ client, result: r }));
}

test('a merge commit of a merged PR into main whose head has a success autopilot/review record from the App passes', async () => {
  const { client, result } = await audit({ ...compareRoute(), ...commitRoutes(A, [pr()], [status('success')]) });
  assert.equal(client.posts.length, 0);
  assert.deepEqual(result.opened, []);
  assert.equal(result.checked, 1);
});

test('the latest record wins: success after an earlier failure passes', async () => {
  const { client } = await audit({ ...compareRoute(), ...commitRoutes(A, [pr()], [status('success'), status('failure')]) });
  assert.equal(client.posts.length, 0);
});

test('a direct push (no associated pull request) opens one main-audit issue naming the commit', async () => {
  const { client } = await audit({ ...compareRoute(), ...commitRoutes(A, [], []) });
  assert.equal(client.posts.length, 1);
  const { path: p, body } = client.posts[0];
  assert.equal(p, `/repos/${REPO}/issues`);
  assert.deepEqual(body.labels, ['main-audit']);
  assert.ok(body.body.includes(A));
  assert.ok(body.body.includes(markerFor(A)));
  assert.ok(body.body.includes(`https://github.com/${REPO}/commit/${A}`));
});

test('a pull request that is not the merged PR for this commit (other merge commit, unmerged, other base) opens one issue', async () => {
  for (const over of [{ merge_commit_sha: sha('9') }, { merged_at: null }, { base: { ref: 'release' } }]) {
    const { client } = await audit({ ...compareRoute(), ...commitRoutes(A, [pr(over)], [status('success')]) });
    assert.equal(client.posts.length, 1, JSON.stringify(over));
  }
});

test('a pull request merged with no autopilot/review record opens one issue', async () => {
  const { client } = await audit({ ...compareRoute(), ...commitRoutes(A, [pr()], [status('success', LOGIN, 'ci/other')]) });
  assert.equal(client.posts.length, 1);
  assert.ok(client.posts[0].body.body.includes(A));
});

test('a failure as the latest record opens one issue; pending and error do too', async () => {
  for (const state of ['failure', 'pending', 'error']) {
    const { client } = await audit({ ...compareRoute(), ...commitRoutes(A, [pr()], [status(state), status('success')]) });
    assert.equal(client.posts.length, 1, state);
  }
});

test('success only on an earlier head opens one issue; only the PR\'s current head is asked for statuses', async () => {
  const earlier = sha('d');
  const routes = { ...compareRoute(), ...commitRoutes(A, [pr()], []), [`/repos/${REPO}/commits/${earlier}/statuses`]: [status('success')] };
  const { client } = await audit(routes);
  assert.equal(client.posts.length, 1);
  const statusGets = client.gets.filter((g) => g.includes('/statuses'));
  assert.ok(statusGets.length >= 1);
  for (const g of statusGets) assert.ok(g.startsWith(`/repos/${REPO}/commits/${HEAD}/statuses`), g);
  assert.ok(!client.gets.some((g) => g.includes(earlier)), 'the earlier head is never requested');
});

test('a success on the merge commit itself (not the PR head) does not count', async () => {
  const routes = { ...compareRoute(), ...commitRoutes(A, [pr()], []), [`/repos/${REPO}/commits/${A}/statuses`]: [status('success')] };
  const { client } = await audit(routes);
  assert.equal(client.posts.length, 1);
  assert.ok(!client.gets.some((g) => g.startsWith(`/repos/${REPO}/commits/${A}/statuses`)));
});

test('a record from any login other than AUTOPILOT_REVIEW_LOGIN does not count', async () => {
  for (const login of ['github-actions[bot]', 'owner-account', 'zuz-autopilot', 'other[bot]']) {
    const { client } = await audit({ ...compareRoute(), ...commitRoutes(A, [pr()], [status('success', login)]) });
    assert.equal(client.posts.length, 1, login);
  }
  // A forged success does not hide the App's own later failure, and a forged failure does not cancel the App's success.
  const bad = await audit({ ...compareRoute(), ...commitRoutes(A, [pr()], [status('success', 'github-actions[bot]'), status('failure')]) });
  assert.equal(bad.client.posts.length, 1);
  const good = await audit({ ...compareRoute(), ...commitRoutes(A, [pr()], [status('failure', 'github-actions[bot]'), status('success')]) });
  assert.equal(good.client.posts.length, 0);
});

test('with AUTOPILOT_REVIEW_LOGIN unset or empty the run fails closed and opens nothing', async () => {
  for (const reviewLogin of [undefined, '', '   ']) {
    const client = stub({ ...issuesRoute(), ...compareRoute(), ...commitRoutes(A, [pr()], [status('success')]) });
    await assert.rejects(runAudit({ client, repo: REPO, reviewLogin, ...pushEvent() }), /AUTOPILOT_REVIEW_LOGIN/);
    assert.equal(client.posts.length, 0);
    assert.equal(client.gets.length, 0, 'no request is made before the variable is known');
  }
});

test('a forced push opens one issue for the push itself', async () => {
  const { client } = await audit({ ...compareRoute(), ...commitRoutes(A, [pr()], [status('success')]) }, pushEvent({ forced: true }));
  assert.equal(client.posts.length, 1);
  assert.ok(client.posts[0].body.body.includes(pushMarkerFor(A, 'forced')));
  assert.deepEqual(client.posts[0].body.labels, ['main-audit']);
});

test('a push whose before is not an ancestor of after opens one issue for the push', async () => {
  for (const st of ['diverged', 'behind']) {
    const { client } = await audit({ ...compareRoute(st), ...commitRoutes(A, [pr()], [status('success')]) });
    const push = client.posts.filter((p) => p.body.body.includes(pushMarkerFor(A, 'forced')));
    assert.equal(push.length, 1, st);
  }
});

test('a push that changes main-audit.yml or main-audit.mjs opens one issue saying so, however many commits touch them', async () => {
  for (const file of ['.github/workflows/main-audit.yml', 'tools/main-audit.mjs']) {
    const B2 = sha('e');
    const commits = [commit(A, [file, 'tools/main-audit.mjs'], [B2]), commit(B2, [file], [BEFORE])];
    const routes = {
      ...compareRoute('ahead', commits),
      ...commitRoutes(A, [pr()], [status('success')], [file, 'tools/main-audit.mjs']),
      ...commitRoutes(B2, [pr({ merge_commit_sha: B2, head: { sha: sha('1') } })], [status('success')], [file]),
    };
    // commitRoutes keys the status route by head; give B2 its own head record.
    routes[`/repos/${REPO}/commits/${sha('1')}/statuses`] = [status('success')];
    const { client } = await audit(routes);
    const changed = client.posts.filter((p) => p.body.body.includes(pushMarkerFor(A, 'audit-changed')));
    assert.equal(changed.length, 1, file);
    assert.equal(client.posts.length, 1, 'only the audit-changed issue');
    // The hidden marker holds only a sha and a kind, never a path, so a backticked path can come only from the issue text.
    assert.ok(changed[0].body.body.includes(`\`${file}\``), `the issue body names ${file}`);
  }
});

test('a commit already named by a hidden marker in an open or a closed main-audit issue opens none', async () => {
  for (const state of ['open', 'closed']) {
    const issues = [{ number: 3, state, body: `earlier\n${markerFor(A)}\n` }];
    const { client } = await audit({ ...issuesRoute(issues), ...compareRoute(), ...commitRoutes(A, [], []) });
    assert.equal(client.posts.length, 0, state);
  }
  // A push-level marker de-duplicates the push issue too.
  const issues = [{ number: 4, state: 'closed', body: pushMarkerFor(A, 'forced') }];
  const { client } = await audit({ ...issuesRoute(issues), ...compareRoute(), ...commitRoutes(A, [pr()], [status('success')]) }, pushEvent({ forced: true }));
  assert.equal(client.posts.length, 0);
  const askedFor = client.gets.filter((g) => g.startsWith(`/repos/${REPO}/issues?`));
  assert.ok(askedFor.length >= 1);
  assert.match(askedFor[0], /labels=main-audit/);
  assert.match(askedFor[0], /state=all/);
});

test('one issue per finding: two bad commits open two issues, and a second run over the same range opens none', async () => {
  const B2 = sha('e');
  const commits = [commit(A, ['x'], [B2]), commit(B2, ['y'], [BEFORE])];
  const routes = { ...compareRoute('ahead', commits), ...commitRoutes(A, [], []), ...commitRoutes(B2, [], []) };
  const { client } = await audit(routes);
  assert.equal(client.posts.length, 2);
  const markers = client.posts.map((p) => p.body.body);
  assert.ok(markers.some((b) => b.includes(markerFor(A))) && markers.some((b) => b.includes(markerFor(B2))));
  const again = await audit({ ...routes, ...issuesRoute(client.posts.map((p, i) => ({ number: i + 1, state: 'open', body: p.body.body }))) });
  assert.equal(again.client.posts.length, 0);
});

test('paged lists are followed: a record on page 2 of the statuses and an issue marker on page 2 of the issues', async () => {
  const filler = Array.from({ length: 100 }, () => status('success', 'github-actions[bot]', 'ci/other'));
  const { client } = await audit({ ...compareRoute(), ...commitRoutes(A, [pr()], [...filler, status('success')]) });
  assert.equal(client.posts.length, 0);
  assert.ok(client.gets.some((g) => /statuses\?.*page=2/.test(g)));

  const manyIssues = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, state: 'closed', body: 'unrelated' }));
  manyIssues.push({ number: 101, state: 'closed', body: markerFor(A) });
  const second = await audit({ ...issuesRoute(manyIssues), ...compareRoute(), ...commitRoutes(A, [], []) });
  assert.equal(second.client.posts.length, 0);
  assert.ok(second.client.gets.some((g) => /issues\?.*page=2/.test(g)));
});

test('a REST error fails the run instead of passing', async () => {
  const client = stub({ ...issuesRoute(), ...compareRoute() }); // no commit routes: GET commits/<sha> throws
  await assert.rejects(runAudit({ client, repo: REPO, reviewLogin: LOGIN, ...pushEvent() }), /stub: no route/);
  const failing = stub({ ...compareRoute(), ...commitRoutes(A, [pr()], [status('success')]), [`/repos/${REPO}/issues`]: () => { throw new Error('HTTP 500'); } });
  await assert.rejects(runAudit({ client: failing, repo: REPO, reviewLogin: LOGIN, ...pushEvent() }), /HTTP 500/);
  const postFails = stub({ ...issuesRoute(), ...compareRoute(), ...commitRoutes(A, [], []) });
  postFails.post = async () => { throw new Error('HTTP 403'); };
  await assert.rejects(runAudit({ client: postFails, repo: REPO, reviewLogin: LOGIN, ...pushEvent() }), /HTTP 403/);
});

test('a forced push whose compare answers 404 falls back to the 26-hour window; a non-forced one fails the run', async () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const notFound = () => { const e = new Error('HTTP 404'); e.status = 404; throw e; };
  const routes = {
    ...issuesRoute(),
    [`/repos/${REPO}/compare/${BEFORE}...${A}`]: notFound,
    [`/repos/${REPO}/commits`]: [commit(A)],
    ...commitRoutes(A, [pr()], [status('success')]),
  };
  const client = stub(routes);
  const r = await runAudit({ client, repo: REPO, reviewLogin: LOGIN, ...pushEvent({ forced: true }), now });
  assert.equal(r.checked, 1);
  assert.equal(client.posts.length, 1);
  assert.ok(client.posts[0].body.body.includes(pushMarkerFor(A, 'forced')));
  const plain = stub(routes);
  await assert.rejects(runAudit({ client: plain, repo: REPO, reviewLogin: LOGIN, ...pushEvent({ forced: false }), now }), /404/);
  assert.equal(plain.posts.length, 0);
});

test('createClient returns parsed JSON on 2xx and throws on a non-2xx answer', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return url.endsWith('/bad') ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({ ok: 1 }) };
  };
  const client = createClient({ token: 't', apiUrl: 'https://api.example.test', fetchImpl });
  assert.deepEqual(await client.get('/good'), { ok: 1 });
  assert.equal(calls[0].url, 'https://api.example.test/good');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer t');
  assert.deepEqual(await client.post('/good', { a: 1 }), { ok: 1 });
  assert.equal(calls[1].init.method, 'POST');
  await assert.rejects(client.get('/bad'), (e) => /HTTP 500/.test(e.message) && e.status === 500);
  await assert.rejects(client.post('/bad', {}), /HTTP 500/);
  assert.throws(() => createClient({ token: '' }), /GITHUB_TOKEN/);
});

test('a scheduled run audits the commits of the last 26 hours on main', async () => {
  const now = new Date('2026-12-20T12:00:00Z');
  let query;
  const routes = {
    ...issuesRoute(),
    [`/repos/${REPO}/commits`]: (q) => { query = q; return [commit(A)]; },
    ...commitRoutes(A, [], []),
  };
  for (const eventName of ['schedule', 'workflow_dispatch']) {
    const client = stub(routes);
    await runAudit({ client, repo: REPO, reviewLogin: LOGIN, eventName, event: {}, now });
    assert.equal(client.posts.length, 1, eventName);
    assert.equal(query.sha, 'main');
    assert.equal(query.since, '2026-12-19T10:00:00.000Z');
  }
});

test('the issue text is neutral: it names the commit and the doc, and states no missing control', async () => {
  const { client } = await audit({ ...compareRoute(), ...commitRoutes(A, [], []) });
  const { title, body } = client.posts[0].body;
  assert.ok(title.includes(A.slice(0, 7)));
  assert.ok(body.includes('docs/ops/main-audit.md'));
  assert.doesNotMatch(`${title}\n${body}`, /disabl|not stop|cannot stop|no control|missing control/i);
});

// ---- the workflow file, read as text ----------------------------------------------------------------------------------

const wfText = fs.readFileSync(path.join(root, '.github/workflows/main-audit.yml'), 'utf8');
const wfCode = wfText.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

test('main-audit.yml triggers: push to main, a daily schedule at a minute that is not :00, and workflow_dispatch', () => {
  assert.match(wfCode, /^on:\n {2}push:\n {4}branches: \[main\]\n/m);
  const cron = /^ {4}- cron: "(\d+) (\d+) \* \* \*"$/m.exec(wfCode);
  assert.ok(cron, 'a daily cron');
  assert.notEqual(cron[1], '0');
  assert.match(wfCode, /^ {2}workflow_dispatch:/m);
  assert.doesNotMatch(wfCode, /pull_request/);
});

test('main-audit.yml permissions are exactly contents, pull-requests, statuses read and issues write; no id-token, no secret but GITHUB_TOKEN', () => {
  const perms = (block) => block.split('\n').map((l) => l.trim()).filter(Boolean).sort();
  const wanted = ['contents: read', 'issues: write', 'pull-requests: read', 'statuses: read'];
  const blocks = [...wfCode.matchAll(/^( *)permissions:\n((?:\1 {2}\S.*\n)+)/gm)];
  assert.ok(blocks.length >= 1);
  for (const b of blocks) assert.deepEqual(perms(b[2]), wanted);
  assert.doesNotMatch(wfCode, /id-token/);
  assert.doesNotMatch(wfCode, /permissions: *(write-all|read-all)/);
  const secrets = [...wfCode.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
  assert.ok(secrets.length >= 1);
  for (const s of secrets) assert.equal(s, 'GITHUB_TOKEN');
  assert.doesNotMatch(wfCode, /secrets\[|toJSON\(secrets|secrets: inherit/);
  assert.match(wfCode, /AUTOPILOT_REVIEW_LOGIN: \$\{\{ vars\.AUTOPILOT_REVIEW_LOGIN \}\}/);
  assert.doesNotMatch(wfCode, /pull_request_target/);
});

test('main-audit.yml has a concurrency group, a timeout and a pinned checkout, and runs the script', () => {
  assert.match(wfCode, /^concurrency:\n {2}group: main-audit\n {2}cancel-in-progress: false$/m);
  assert.match(wfCode, /timeout-minutes: \d+/);
  assert.match(wfCode, /uses: actions\/checkout@[0-9a-f]{40} # v\d/);
  assert.match(wfCode, /run: node tools\/main-audit\.mjs/);
  assert.match(wfCode, /runs-on: \$\{\{ fromJSON\(vars\.CI_RUNS_ON \|\| '"ubuntu-latest"'\) \}\}/);
});
