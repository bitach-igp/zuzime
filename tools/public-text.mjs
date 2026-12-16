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

// A 12-digit number is a fixture when it is one repeated digit, the AWS documentation id, or eleven zeros and one
// digit.
const fixture = (id) => /^(\d)\1{11}$/.test(id) || id === '123456789012' || /^0{11}\d$/.test(id);

const ARN = /(?<![\w-])arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:(?<id>\d{12})(?!\d)/gi;
// A UUID's last group is 12 hex characters: when they are all digits it looks like an id but is not one.
const UUID = /(?<![0-9A-Za-z])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-(?<id>[0-9a-f]{12})(?![0-9A-Za-z])/gi;
// Not inside a longer number or a hex or word run (a letter or digit on either side); a hyphen or an underscore
// does not hide an id (`name-<id>`). Not the tail or head of a decimal; not behind a plus sign (E.164).
const BARE_ID = /(?<![0-9A-Za-z])(?<!\d\.)(?<!\+)(?<id>\d{12})(?![0-9A-Za-z])(?!\.\d)/g;
// A bare Israeli number (country code 972, nine more digits) is a phone number only when a phone word leads it.
const PHONE_WORD = /\b(?:tel|phone|mobile|msisdn|whatsapp|sms|e\.?164|fax)\b[^\d]{0,20}$/i;
const phone = (id, before) => /^972\d{9}$/.test(id) && PHONE_WORD.test(before);

function arnIds(line) {
  const at = new Set();
  let n = 0;
  for (const m of line.matchAll(ARN)) {
    at.add(m.index + m[0].length - m.groups.id.length);
    if (!fixture(m.groups.id)) n += 1;
  }
  return { n, at };
}

const countArn = (line) => arnIds(line).n;

function countBareIds(line) {
  const skip = arnIds(line).at; // an id in an ARN is the arn-account rule's hit, not counted twice
  for (const m of line.matchAll(UUID)) skip.add(m.index + m[0].length - m.groups.id.length);
  let n = 0;
  for (const m of line.matchAll(BARE_ID)) {
    if (skip.has(m.index)) continue;
    if (!fixture(m.groups.id) && !phone(m.groups.id, line.slice(0, m.index))) n += 1;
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
].map((x) => new RegExp(x, 'gi'));

const SECRET_NOUN =
  String.raw`(?:passwords?|passphrases?|credentials?|secrets?|tokens?|api[ -]?keys?|private\s+keys?|signing\s+keys?|recovery\s+codes?|backup\s+codes?|seed\s+phrases?|mfa\s+seeds?)`;
const CRED = [
  // "<credential> ... kept in / stored on / written down at ..."
  new RegExp(
    String.raw`\b${SECRET_NOUN}\b[^.\n]{0,60}?\b(?:kept|stored|saved|held|written(?:\s+down)?|printed|stashed|pasted|lives?|sits?)\s+(?:in|on|at|inside|under|with|by)\b`,
    'gi',
  ),
  // "a copy of the <credential>"
  new RegExp(String.raw`\bcop(?:y|ies)\s+of\s+(?:the\s+|a\s+|an\s+|our\s+|your\s+)?(?:\w+\s+){0,2}(?:passwords?|credentials?|secrets?|keys?|tokens?|recovery\s+codes?)\b`, 'gi'),
];

// A paragraph rule matches over the paragraph with its lines joined by one space, so a phrase that a hard wrap
// splits is still found. A blank line, a list item, a quote or a fence line starts a new paragraph, and a heading,
// a table row and every line inside a code fence is a paragraph of its own, so phrases are never joined across
// those. A hit is reported at the line where the match starts, one per start line.
const PARA_START = /^\s*(?:[-*+]\s|\d+[.)]\s|>)/;
const SINGLE = /^\s*(?:#|\|)/;
// A fence opens with three or more backticks or tildes and closes with the same character, at least as many of
// them, and nothing else on the line. A fence that never closes is ignored (its lines stay ordinary text), so a
// stray marker cannot turn the rest of the file into one-line paragraphs.
const FENCE_OPEN = /^\s*(?<mark>`{3,}|~{3,})/;
function fenceMap(lines) {
  const kind = new Array(lines.length).fill(0); // 0 text, 1 marker line, 2 fenced content
  let open = null;
  lines.forEach((line, i) => {
    if (open) {
      const m = FENCE_OPEN.exec(line);
      if (m && m.groups.mark[0] === open.mark[0] && m.groups.mark.length >= open.mark.length && line.trim() === m.groups.mark) {
        kind[open.at] = 1;
        kind[i] = 1;
        for (let k = open.at + 1; k < i; k += 1) kind[k] = 2;
        open = null;
      }
    } else {
      const m = FENCE_OPEN.exec(line);
      if (m) open = { mark: m.groups.mark, at: i };
    }
  });
  return kind;
}
function paragraphRule(patterns) {
  return (lines) => {
    const hits = [];
    let para = [];
    const flush = () => {
      if (para.length === 0) return;
      let text = '';
      const starts = []; // offset of each line inside the joined text, ascending
      for (const { line, no } of para) {
        starts.push({ at: text.length, no });
        text += `${text ? ' ' : ''}${line.trim()}`;
      }
      const seen = new Set();
      for (const re of patterns) {
        for (const m of text.matchAll(re)) {
          let lo = 0;
          let hi = starts.length - 1;
          while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (starts[mid].at <= m.index) lo = mid;
            else hi = mid - 1;
          }
          seen.add(starts[lo].no);
        }
      }
      hits.push(...seen);
      para = [];
    };
    const kind = fenceMap(lines);
    lines.forEach((line, i) => {
      if (kind[i] === 1) return flush();
      if (line.trim() === '') return flush();
      if (kind[i] === 2 || SINGLE.test(line)) {
        flush();
        para.push({ line, no: i + 1 });
        return flush();
      }
      if (PARA_START.test(line)) flush();
      para.push({ line, no: i + 1 });
    });
    flush();
    return hits;
  };
}

const perLine = (count) => (lines) => lines.flatMap((line, i) => Array.from({ length: count(line) }, () => i + 1));

export const RULES = [
  { id: 'account-id', mdOnly: false, find: perLine(countBareIds) },
  { id: 'arn-account', mdOnly: false, find: perLine(countArn) },
  { id: 'internal-host', mdOnly: true, find: perLine(countHosts) },
  { id: 'gap-phrase', mdOnly: true, find: paragraphRule(GAP) },
  { id: 'credential-location', mdOnly: true, find: paragraphRule(CRED) },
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
    else if (c === '{' && glob.indexOf('}', i) > i) {
      const end = glob.indexOf('}', i);
      re += `(?:${glob.slice(i + 1, end).split(',').map((x) => x.replace(/[.+^${}()|[\]\\*?]/g, '\\$&')).join('|')})`;
      i = end;
    }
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

// stderr is piped, not inherited: a failure is reported by `refuse` as a fixed sentence, never as git's own text (T-1645).
function trackedFiles(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 })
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
    for (const r of rules) for (const line of r.find(lines)) hits.push({ file, line, rule: r.id });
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
    const raised = RULE_IDS.filter((r) => now[r] > (baseline[r] ?? 0)); // a missing key counts as zero, as in the check
    if (raised.length > 0) {
      console.error(
        `public-text: refusing to raise a baseline total (${raised.map((r) => `${r}: ${now[r]} above ${baseline[r] ?? 0}`).join(', ')}); a baseline only falls`,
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
  const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const refuse = (e) => {
    const said = `${e?.stderr ?? ''}`;
    console.error(
      /dubious ownership|safe\.directory/i.test(said)
        ? 'public-text: git refuses this directory (dubious ownership); mark it with `git config --global --add safe.directory <path>` and run again'
        : 'public-text: run it inside the git repository',
    );
    process.exit(2);
  };
  let root;
  try {
    root = git(['rev-parse', '--show-toplevel']).trim();
  } catch (e) {
    refuse(e);
  }
  try {
    trackedFiles(root);
  } catch (e) {
    refuse(e);
  }
  process.exitCode = main(process.argv.slice(2), root);
}
