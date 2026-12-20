#!/usr/bin/env node
// T-0080: audit of the commits that reach `main`. Each commit must be the merge commit of a merged pull request into `main` whose
// head SHA carries an `autopilot/review` status with state `success` as its latest record, posted by the login in the repository
// variable AUTOPILOT_REVIEW_LOGIN. One issue labelled `main-audit` is opened per finding; nothing is reverted. What an issue means
// and how to close one: docs/ops/main-audit.md. Dependency-free, Node >= 22 (global fetch).
//
// Environment (the CLI): GITHUB_TOKEN, GITHUB_REPOSITORY, AUTOPILOT_REVIEW_LOGIN, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH,
// GITHUB_API_URL (optional). A push event audits `before..after` along the first parent; a schedule or a manual run audits the
// commits of the last 26 hours on `main`.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const LABEL = 'main-audit';
export const REVIEW_CONTEXT = 'autopilot/review';
export const BRANCH = 'main';
export const WINDOW_HOURS = 26;
export const AUDIT_FILES = ['.github/workflows/main-audit.yml', 'tools/main-audit.mjs'];
const DOC = 'docs/ops/main-audit.md';
const PER_PAGE = 100;
const MAX_PAGES = 100;
const ZERO = /^0{40}$/;

export const markerFor = (sha) => `<!-- main-audit:${sha} -->`;
export const pushMarkerFor = (after, kind) => `<!-- main-audit:push:${after}:${kind} -->`;

/** A REST client over fetch: get(path) and post(path, body) return parsed JSON and throw on any non-2xx answer. */
export function createClient({ token, apiUrl = 'https://api.github.com', fetchImpl = globalThis.fetch }) {
  if (!token) throw new Error('GITHUB_TOKEN is not set');
  const call = async (method, path, body) => {
    const res = await fetchImpl(`${apiUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'main-audit',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      const err = new Error(`GitHub ${method} ${path.split('?')[0]} answered HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  };
  return { get: (path) => call('GET', path), post: (path, body) => call('POST', path, body) };
}

/** Every item of a list endpoint, page by page (per_page=100) until a short page. */
export async function paginate(client, path) {
  const sep = path.includes('?') ? '&' : '?';
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const items = await client.get(`${path}${sep}per_page=${PER_PAGE}&page=${page}`);
    if (!Array.isArray(items)) throw new Error(`expected a list from ${path.split('?')[0]}`);
    all.push(...items);
    if (items.length < PER_PAGE) return all;
  }
  throw new Error(`${path.split('?')[0]} has more than ${MAX_PAGES} pages`);
}

const commitUrl = (repo, sha) => `https://github.com/${repo}/commit/${sha}`;
const short = (sha) => sha.slice(0, 7);

function finding({ repo, sha, kind, title, lines }) {
  const body = [`${lines.join('\n\n')}`, `Commit: ${commitUrl(repo, sha)}`, `What to do: see \`${DOC}\`.`, markerFor(sha)].join('\n\n');
  return { marker: markerFor(sha), kind, sha, title, body };
}

function pushFinding({ repo, after, kind, title, lines }) {
  const body = [lines.join('\n\n'), `Commit: ${commitUrl(repo, after)}`, `What to do: see \`${DOC}\`.`, pushMarkerFor(after, kind)].join('\n\n');
  return { marker: pushMarkerFor(after, kind), kind, sha: after, title, body };
}

/** The finding for one commit, or null when it arrived through a merged, reviewed pull request. */
export async function checkCommit({ client, repo, sha, reviewLogin }) {
  const pulls = await paginate(client, `/repos/${repo}/commits/${sha}/pulls`);
  const merged = pulls.find((p) => p.merged_at && p.base?.ref === BRANCH && p.merge_commit_sha === sha);
  if (!merged) {
    return finding({
      repo,
      sha,
      kind: 'no-pull-request',
      title: `main-audit: ${short(sha)} is not the merge commit of a merged pull request`,
      lines: [`Commit \`${sha}\` is on \`${BRANCH}\` and no merged pull request into \`${BRANCH}\` has it as its merge commit.`],
    });
  }
  const head = merged.head?.sha;
  const statuses = await paginate(client, `/repos/${repo}/commits/${head}/statuses`);
  const records = statuses.filter((s) => s.context === REVIEW_CONTEXT && s.creator?.login === reviewLogin);
  const prLine = `Pull request #${merged.number} (https://github.com/${repo}/pull/${merged.number}), head \`${head}\``;
  if (records.length === 0) {
    return finding({
      repo,
      sha,
      kind: 'no-review-record',
      title: `main-audit: ${short(sha)} has no ${REVIEW_CONTEXT} record`,
      lines: [`${prLine}, has no \`${REVIEW_CONTEXT}\` status from the configured review login.`],
    });
  }
  const latest = records[0];
  if (latest.state !== 'success') {
    return finding({
      repo,
      sha,
      kind: 'review-not-success',
      title: `main-audit: ${short(sha)} latest ${REVIEW_CONTEXT} record is ${latest.state}`,
      lines: [`${prLine}, has \`${latest.state}\` as the latest \`${REVIEW_CONTEXT}\` record from the configured review login.`],
    });
  }
  return null;
}

/** `after` first, then its first parents as far as the compared commits go, stopping at `before`. */
export function firstParentChain(commits, before, after) {
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  const chain = [];
  const seen = new Set();
  for (let sha = after; sha && sha !== before && bySha.has(sha) && !seen.has(sha); ) {
    seen.add(sha);
    chain.push(sha);
    sha = bySha.get(sha).parents?.[0]?.sha;
  }
  return chain;
}

async function windowCommits({ client, repo, now }) {
  const since = new Date(now.getTime() - WINDOW_HOURS * 3600 * 1000).toISOString();
  const list = await paginate(client, `/repos/${repo}/commits?sha=${BRANCH}&since=${encodeURIComponent(since)}`);
  return list.map((c) => c.sha);
}

async function compareCommits({ client, repo, before, after }) {
  const base = `/repos/${repo}/compare/${before}...${after}`;
  let status;
  const commits = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const res = await client.get(`${base}?per_page=${PER_PAGE}&page=${page}`);
    status = res.status;
    commits.push(...(res.commits ?? []));
    if ((res.commits ?? []).length < PER_PAGE) break;
  }
  return { status, commits };
}

/**
 * Audits the commits a run covers and opens one issue per finding not already named in a `main-audit` issue (open or closed).
 * Returns { checked, findings, opened }. Throws on any REST error and when `reviewLogin` is unset or empty.
 */
export async function runAudit({ client, repo, reviewLogin, eventName = 'schedule', event = {}, now = new Date() }) {
  const login = typeof reviewLogin === 'string' ? reviewLogin.trim() : '';
  if (!login) throw new Error('AUTOPILOT_REVIEW_LOGIN is unset or empty: the audit cannot tell a genuine review record from another, so it stops');

  const issues = await paginate(client, `/repos/${repo}/issues?labels=${LABEL}&state=all`);
  const known = issues.map((i) => i.body ?? '');
  const isKnown = (marker) => known.some((b) => b.includes(marker));

  const findings = [];
  let shas;
  let pushAfter;
  const isPush = eventName === 'push' && event.after && event.before && !ZERO.test(event.before);
  if (isPush) {
    pushAfter = event.after;
    let compared;
    try {
      compared = await compareCommits({ client, repo, before: event.before, after: event.after });
    } catch (err) {
      if (!(event.forced && err.status === 404)) throw err;
    }
    if (compared) {
      shas = firstParentChain(compared.commits, event.before, event.after);
    } else {
      shas = await windowCommits({ client, repo, now });
    }
    if (event.forced || (compared && !['ahead', 'identical'].includes(compared.status))) {
      findings.push(
        pushFinding({
          repo,
          after: event.after,
          kind: 'forced',
          title: `main-audit: push to ${BRANCH} ending at ${short(event.after)} was forced or not a fast-forward`,
          lines: [`The push to \`${BRANCH}\` from \`${event.before}\` to \`${event.after}\` was forced, or \`${event.before}\` is not an ancestor of \`${event.after}\`.`],
        }),
      );
    }
  } else if (eventName === 'push' && event.after) {
    pushAfter = event.after;
    shas = [event.after];
  } else {
    shas = await windowCommits({ client, repo, now });
  }

  const auditChanged = [];
  for (const sha of shas) {
    const detail = await client.get(`/repos/${repo}/commits/${sha}`);
    const touched = (detail.files ?? []).map((f) => f.filename).filter((f) => AUDIT_FILES.includes(f));
    if (touched.length > 0) auditChanged.push({ sha, touched });
    const f = await checkCommit({ client, repo, sha, reviewLogin: login });
    if (f) findings.push(f);
  }
  if (auditChanged.length > 0) {
    const files = [...new Set(auditChanged.flatMap((c) => c.touched))].sort();
    findings.push(
      pushFinding({
        repo,
        after: pushAfter ?? auditChanged[0].sha,
        kind: 'audit-changed',
        title: `main-audit: ${files.map((f) => f.split('/').pop()).join(' and ')} changed on ${BRANCH}`,
        lines: [`The audit's own files changed on \`${BRANCH}\`: ${files.map((f) => `\`${f}\``).join(', ')} (commits: ${auditChanged.map((c) => `\`${c.sha}\``).join(', ')}).`],
      }),
    );
  }

  const opened = [];
  for (const f of findings) {
    if (isKnown(f.marker)) continue;
    const issue = await client.post(`/repos/${repo}/issues`, { title: f.title, body: f.body, labels: [LABEL] });
    known.push(f.body);
    opened.push({ marker: f.marker, kind: f.kind, sha: f.sha, url: issue?.html_url });
  }
  return { checked: shas.length, findings, opened };
}

async function main(env = process.env) {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) throw new Error('GITHUB_REPOSITORY is not set');
  const eventName = env.GITHUB_EVENT_NAME ?? 'workflow_dispatch';
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const client = createClient({ token: env.GITHUB_TOKEN, ...(env.GITHUB_API_URL ? { apiUrl: env.GITHUB_API_URL } : {}) });
  const result = await runAudit({ client, repo, reviewLogin: env.AUTOPILOT_REVIEW_LOGIN, eventName, event: eventName === 'push' ? event : {} });
  console.log(`main-audit: checked ${result.checked} commit(s), ${result.findings.length} finding(s), opened ${result.opened.length} issue(s)`);
  for (const o of result.opened) console.log(`opened: ${o.url ?? o.kind}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`::error::main-audit failed: ${err.message}`);
    process.exit(1);
  });
}
