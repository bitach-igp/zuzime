#!/usr/bin/env node
// T-1574: the public-text lint. This repository is public (docs/setup/public-repo.md), so tracked text must not
// carry account ids, ARNs, internal hostnames, or statements about a missing control, an accepted risk, an open
// finding, or where a credential is kept.
//
//   node tools/public-text.mjs                       check: a rule whose total rose above its baseline fails
//   node tools/public-text.mjs --baseline            write one total per rule (refuses to raise a total)
//   node tools/public-text.mjs --list [--rule a,b] [--path <prefix>]
//                                                    `file:line rule` for every hit, for local use only
//
// CI output names a rule and its counts, never a path or the matched text. `--list` is never run in CI and its
// output is never committed or posted. The allow file is tools/public-text-allow.json.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ALLOW_FILE = 'tools/public-text-allow.json';

const isMd = (file) => /\.md$/i.test(file);

// A 12-digit number is a fixture when it is one repeated digit, the AWS documentation id, eleven zeros and one
// digit, or (outside an ARN, see `phone`) an E.164 phone number.
const fixture = (id) => /^(\d)\1{11}$/.test(id) || id === '123456789012' || /^0{11}\d$/.test(id);

const ARN = /(?<![\w-])arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:(?<id>\d{12})(?!\d)/gi;
// Not inside a UUID, a hex run or a longer number; not the tail of a decimal; not behind a plus sign (E.164).
const BARE_ID = /(?<![\w-])(?<!\d\.)(?<!\+)(?<id>\d{12})(?![\w-])(?!\.\d)/g;
// Israel's country code (the product's market): a bare 972 followed by nine digits is a phone number.
const phone = (id) => /^972\d{9}$/.test(id);

function accountIds(line) {
  const inArn = new Set();
  let n = 0;
  for (const m of line.matchAll(ARN)) {
    inArn.add(m.index + m[0].length - m.groups.id.length);
    if (!fixture(m.groups.id)) n += 1;
  }
  return { arn: n, inArn };
}

const countArn = (line) => accountIds(line).arn;

function countBareIds(line) {
  const { inArn } = accountIds(line);
  let n = 0;
  for (const m of line.matchAll(BARE_ID)) {
    if (inArn.has(m.index)) continue; // the arn-account rule's hit, not counted twice
    if (!fixture(m.groups.id) && !phone(m.groups.id)) n += 1;
  }
  return n;
}

// AWS-internal DNS names and private IPv4 addresses, one alternation so overlapping forms count once.
const HOST = new RegExp(
  [
    // database, load balancer, cache and file-system endpoints: at least a name and a region or cluster label
    String.raw`(?<![\w.-])(?:[a-z0-9-]+\.){2,}(?:rds|elb|cache|efs|docdb|redshift|memorydb)(?:-[a-z0-9-]+)?\.amazonaws\.com(?![\w-])`,
    String.raw`(?<![\w.-])(?:[a-z0-9-]+\.)+compute(?:-1)?\.amazonaws\.com(?![\w-])`,
    String.raw`(?<![\w.-])[a-z0-9-]+(?:\.[a-z0-9-]+)*\.internal(?![\w-])`,
    String.raw`(?<![\d.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})(?!\d|\.\d)`,
  ].join('|'),
  'gi',
);
// Docker's own name for the machine that runs the container is not an internal host of ours.
const countHosts = (line) => [...line.matchAll(HOST)].filter((m) => !/\.docker\.internal$/i.test(m[0])).length;

// Generic wording only: nothing here names a system, host or control of this project. A hit is a statement, so
// prose that merely names the topics ("open risks and owner decisions go to ...") does not match.
const CONTROL =
  String.raw`(?:rate[ -]limit(?:ing)?|encryption|authentication|authorization|monitoring|alerting|mfa|2fa|firewall|waf|backups?|audit(?:ing| logs?)?|access control|separation of duties)`;
const GAP = [
  // a risk, finding or gap is open / accepted / unresolved
  String.raw`\b(?:risk|finding|gap|weakness|vulnerability)s?\s+(?:is|are|was|were|remains?|stays?|has\s+been|have\s+been)\s+(?:currently\s+|still\s+)?(?:open|accepted|unresolved|outstanding|unfixed|unmitigated|unaddressed|not\s+(?:yet\s+)?(?:fixed|mitigated|addressed|closed))\b`,
  // accepting a risk
  String.raw`\baccept(?:s|ed|ing)?\s+(?:the|this|that)\s+(?:\w+\s+)?risk\b`,
  String.raw`\baccepted\s+(?:\w+\s+)?risk\b`,
  String.raw`\brisk\s+accepted\b`,
  // known or open weaknesses
  String.raw`\bknown\s+(?:security\s+)?(?:gap|weakness|vulnerabilit(?:y|ies))\b`,
  String.raw`\bopen\s+(?:security\s+)?(?:finding|vulnerabilit(?:y|ies))\b`,
  // a control that is missing
  String.raw`\b(?:there\s+(?:is|are)|we\s+(?:have|lack)|(?:it|this|that)\s+(?:has|lacks)|is|are)\s+no\s+(?:\w+[ -]){0,2}${CONTROL}\b`,
  String.raw`\b(?:is|are|was|were|remains?)\s+(?:currently\s+|still\s+)?not\s+(?:yet\s+)?(?:enforced|encrypted|protected|monitored|rate[ -]limited|audited|in\s+place)\b`,
  String.raw`\b(?:control|check|safeguard|mitigation|protection)s?\s+(?:is|are)\s+(?:missing|absent|lacking|not\s+(?:in\s+place|present|implemented))\b`,
  String.raw`\bmissing\s+(?:a\s+|an\s+|the\s+)?(?:security\s+)?(?:control|safeguard|mitigation)\b`,
].map((s) => new RegExp(s, 'i'));
const countGap = (line) => (GAP.some((re) => re.test(line)) ? 1 : 0);

const SECRET_NOUN =
  String.raw`(?:passwords?|passphrases?|credentials?|secrets?|tokens?|api[ -]?keys?|private\s+keys?|signing\s+keys?|recovery\s+codes?|backup\s+codes?|seed\s+phrases?|mfa\s+seeds?)`;
const CRED = [
  // "<credential> ... kept in / stored on / written down at ..."
  new RegExp(
    String.raw`\b${SECRET_NOUN}\b[^.\n]{0,60}?\b(?:kept|stored|saved|held|written(?:\s+down)?|printed|stashed|pasted|lives?|sits?)\s+(?:in|on|at|inside|under|with|by)\b`,
    'i',
  ),
  // "a copy of the <credential>"
  new RegExp(String.raw`\bcop(?:y|ies)\s+of\s+(?:the\s+|a\s+|an\s+|our\s+|your\s+)?(?:\w+\s+){0,2}(?:passwords?|credentials?|secrets?|keys?|tokens?|recovery\s+codes?)\b`, 'i'),
];
const countCred = (line) => (CRED.some((re) => re.test(line)) ? 1 : 0);

export const RULES = [
  { id: 'account-id', mdOnly: false, count: countBareIds },
  { id: 'arn-account', mdOnly: false, count: countArn },
  { id: 'internal-host', mdOnly: true, count: countHosts },
  { id: 'gap-phrase', mdOnly: true, count: countGap },
  { id: 'credential-location', mdOnly: true, count: countCred },
];
const RULE_IDS = RULES.map((r) => r.id).sort();

const SKIP_NAMES = new Set(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb', '.terraform.lock.hcl', 'Cargo.lock', 'poetry.lock']);
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.bmp', '.pdf', '.zip', '.gz', '.tgz', '.woff', '.woff2',
  '.ttf', '.otf', '.eot', '.mp3', '.mp4', '.mov', '.wasm', '.jar', '.keystore', '.sqlite', '.db', '.bin',
]);
const MAX_BYTES = 5 * 1024 * 1024;

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

// Loads and validates the allow file. Returns { allow, baseline, problems }; messages carry the entry number and
// the problem, never the entry's path or reason text.
export function loadAllow(root) {
  const problems = [];
  let data;
  try {
    data = JSON.parse(readFileSync(join(root, ALLOW_FILE), 'utf8'));
  } catch (e) {
    return { allow: [], baseline: {}, data: null, problems: [`${ALLOW_FILE} is missing or not JSON (${e.code ?? 'parse error'})`] };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) problems.push(`${ALLOW_FILE} must be an object`);
  const allow = Array.isArray(data?.allow) ? data.allow : [];
  if (!Array.isArray(data?.allow)) problems.push(`${ALLOW_FILE}: "allow" must be an array`);
  const baseline = data?.baseline && typeof data.baseline === 'object' && !Array.isArray(data.baseline) ? data.baseline : {};
  if (baseline !== data?.baseline) problems.push(`${ALLOW_FILE}: "baseline" must be an object`);
  allow.forEach((e, i) => {
    const n = `allow entry ${i + 1}`;
    if (!e || typeof e !== 'object') return problems.push(`${n} is not an object`);
    if (typeof e.path !== 'string' || e.path.trim() === '') problems.push(`${n} has no path`);
    if (e.rule !== '*' && !RULE_IDS.includes(e.rule)) problems.push(`${n} names an unknown rule`);
    if (typeof e.reason !== 'string' || e.reason.trim() === '') problems.push(`${n} has no reason: an allow entry must say why`);
  });
  for (const [rule, n] of Object.entries(baseline)) {
    if (!RULE_IDS.includes(rule)) problems.push('baseline names an unknown rule');
    else if (!Number.isInteger(n) || n < 0) problems.push(`baseline for ${rule} is not a non-negative integer`);
  }
  return { allow, baseline, data, problems };
}

function trackedFiles(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
}

// Every hit as { file, line, rule }, one per match for the id and host rules and one per line for the phrase rules.
export function scan(root, allow) {
  const exempt = allow.filter((e) => e && typeof e.path === 'string').map((e) => ({ re: globToRegExp(e.path), rule: e.rule }));
  const hits = [];
  for (const file of trackedFiles(root)) {
    if (SKIP_NAMES.has(basename(file)) || BINARY_EXT.has(extname(file).toLowerCase())) continue;
    let buf;
    try {
      buf = readFileSync(join(root, file));
    } catch {
      continue; // listed but deleted or a dangling link
    }
    if (buf.length > MAX_BYTES || buf.subarray(0, 8000).includes(0)) continue;
    const skipped = (rule) => exempt.some((e) => (e.rule === '*' || e.rule === rule) && e.re.test(file));
    const rules = RULES.filter((r) => (!r.mdOnly || isMd(file)) && !skipped(r.id));
    if (rules.length === 0) continue;
    const lines = buf.toString('utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      for (const r of rules) {
        const n = r.count(lines[i]);
        for (let k = 0; k < n; k += 1) hits.push({ file, line: i + 1, rule: r.id });
      }
    }
  }
  return hits;
}

export const totals = (hits) => Object.fromEntries(RULES.map((r) => [r.id, hits.filter((h) => h.rule === r.id).length]));

function parseArgs(argv) {
  const o = { list: false, baseline: false, rules: null, path: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--list') o.list = true;
    else if (a === '--baseline') o.baseline = true;
    else if (a === '--rule') o.rules = String(argv[(i += 1)] ?? '').split(',').filter(Boolean);
    else if (a === '--path') o.path = String(argv[(i += 1)] ?? '');
    else return { error: `unknown argument ${a}` };
  }
  if (o.list && o.baseline) return { error: '--list and --baseline cannot be used together' };
  if ((o.rules || o.path) && !o.list) return { error: '--rule and --path belong to --list' };
  if (o.rules && (o.rules.length === 0 || o.rules.some((r) => !RULE_IDS.includes(r)))) {
    return { error: `--rule takes a comma list of: ${RULE_IDS.join(', ')}` };
  }
  return o;
}

export function main(argv, root) {
  const o = parseArgs(argv);
  if (o.error) {
    console.error(`public-text: ${o.error}`);
    return 2;
  }
  const { allow, baseline, data, problems } = loadAllow(root);
  if (problems.length > 0) {
    console.error(`public-text: the allow file is invalid:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    return 1;
  }
  const hits = scan(root, allow);

  if (o.list) {
    const wanted = hits
      .filter((h) => (!o.rules || o.rules.includes(h.rule)) && h.file.startsWith(o.path))
      .map((h) => `${h.file}:${h.line} ${h.rule}`)
      .sort();
    if (wanted.length > 0) console.log(wanted.join('\n'));
    return 0;
  }

  const now = totals(hits);
  if (o.baseline) {
    const raised = RULE_IDS.filter((r) => r in baseline && now[r] > baseline[r]);
    if (raised.length > 0) {
      console.error(
        `public-text: refusing to raise a baseline total (${raised.map((r) => `${r}: ${now[r]} above ${baseline[r]}`).join(', ')}); a baseline only falls`,
      );
      return 1;
    }
    const next = { allow: data.allow, baseline: Object.fromEntries(RULE_IDS.map((r) => [r, now[r]])) };
    writeFileSync(join(root, ALLOW_FILE), `${JSON.stringify(next, null, 2)}\n`);
    console.log(`public-text: baseline written (${RULE_IDS.map((r) => `${r} ${now[r]}`).join(', ')})`);
    return 0;
  }

  const rose = RULE_IDS.filter((r) => now[r] > (baseline[r] ?? 0));
  if (rose.length > 0) {
    console.error('public-text: new hits above the baseline:');
    for (const r of rose) console.error(`  ${r}: ${now[r]} (baseline ${baseline[r] ?? 0})`);
    console.error(
      'Remove the new text, or argue an allow entry with a reason (docs/setup/public-repo.md, "Lint"). Locally, `node tools/public-text.mjs --list --rule <rule>` finds them; never paste or commit its output.',
    );
    return 1;
  }
  const fell = RULE_IDS.filter((r) => now[r] < (baseline[r] ?? 0));
  console.log(
    `public-text: ok, no rule is above its baseline${fell.length > 0 ? ` (below: ${fell.map((r) => `${r} ${now[r]} of ${baseline[r]}`).join(', ')}; \`--baseline\` lowers it)` : ''}`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let root;
  try {
    root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    console.error('public-text: run it inside the git repository');
    process.exit(2);
  }
  process.exitCode = main(process.argv.slice(2), root);
}
