#!/usr/bin/env node
// Card graph: which task cards are ready, and which may run side by side (T-0097).
//
//   node tools/cards/graph.mjs ready [--tasks specs/tasks] [--git-log <file|->] [--in-flight T-0001 T-0002] [--json]
//   node tools/cards/graph.mjs lanes --max 3 [same options]
//   node tools/cards/graph.mjs blocked|held [same options]   why a card is not ready, one line per card
//   node tools/cards/graph.mjs stale [--check] [same options]  cards whose STATUS or README row still says the PR is pending, open or a draft after their merge (T-1653)
//   node tools/cards/graph.mjs --why T-0723 [same options]    the classification evidence for one card
//
// A card's prose says whether it can be built: the first STATUS line, a title prefix (BLOCKED, SCOPING:, ...) and the
// README index row are read into one status: ready | blocked | superseded | needs-owner | scoping | deferred.
// `ready` and `lanes` keep only `ready` cards that no unmet `after` or in-flight card holds back.
// A card whose first STATUS line says SLICED into named children is `sliced`: done when every child is done, held otherwise.
//
// Pass `git log --format=%s origin/main` as --git-log; without it only a card's own STATUS can mark it done.
// The `[P]` marker is reported but never trusted: lanes are decided by the Files: lists.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ID = /^T-\d{4}$/;
// Prose classification. Categories in precedence order: the first one with any evidence names the card's status.
const CATEGORIES = ['superseded', 'blocked', 'needs-owner', 'scoping', 'deferred'];
// Each source has its own rules: [category, pattern]. STATUS and title are case-sensitive on purpose (the cards shout
// their holds: "BLOCKED", "WAITING ON"); the README cell is lower-cased prose, so it matches without case.
// SCOPED and SCOPE ONLY are not holds: those cards are build-ready (or a plan that may be built).
const STATUS_RULES = [
  ['superseded', /\bSUPERSEDED\b/],
  ['superseded', /\bRESCOPED\b/],
  ['superseded', /\bfolded into\b/i],
  ['blocked', /\bBLOCKED\b/],
  ['blocked', /\bWAITING\b/],
  ['blocked', /\bWAITS\b/],
  ['blocked', /\bstill waiting\b/i],
  ['needs-owner', /\bOWNER DECISION/],
  ['needs-owner', /\bNEEDS OWNER\b/i],
  ['needs-owner', /needs-human/i],
  ['needs-owner', /RETIRE UNLESS/],
  ['scoping', /\bSCOPING\b/],
  ['scoping', /\bNOT build-ready\b/i],
  ['deferred', /\bDEFERRED\b/],
];
const TITLE_RULES = [
  ['superseded', /^SUPERSEDED\b/],
  ['blocked', /^BLOCKED\b/],
  ['blocked', /^WAITING\b/],
  ['needs-owner', /^NEEDS OWNER\b/],
  ['needs-owner', /^OWNER DECISION\b/],
  ['needs-owner', /^WIRE OR DELETE\b/],
  ['scoping', /^SCOPING\b/],
  ['scoping', /^DESIGN\b/],
  ['deferred', /^DEFERRED\b/],
];
// The card body is scanned too, conservatively: only phrases that mean "do not build yet". The closing line every
// card carries, "Stop and ask on conflict with the spec", is not a hold.
const BODY_RULES = [
  ['blocked', /\bWAITING ON\b/],
  ['needs-owner', /\bDecision for the owner\b/i],
  ['needs-owner', /\bstop and ask\b(?! on conflict with the spec)/i],
  ['scoping', /\bScoping card, not built\b/i],
  ['scoping', /\bNOT build-ready\b/],
];
const INDEX_RULES = [
  ['superseded', /\b(?:SUPERSEDED|RESCOPED|RETIRED)\b/i],
  ['superseded', /\bfolded into\b/i],
  ['blocked', /\bBLOCKED\b/i],
  ['blocked', /\bWAIT(?:S|ING)\b/i],
  ['needs-owner', /\bneeds owner\b/i],
  ['needs-owner', /\bowner decision\b/i],
  ['needs-owner', /needs-human/i],
  ['scoping', /\bSCOPING\b/i],
  ['scoping', /\bnot build-ready\b/i],
  ['deferred', /\bDEFERRED\b/i],
  ['deferred', /\bheld\b/i],
];
const DONE_STATUS = /^(DONE|RETIRED|DECIDED)\b/;
// Prose that says nothing is left to build ("decided (owner, ...)", "done 2026-11-22"): done only when no README hold
// contradicts it and every `after` card is done.
const SOFT_DONE_STATUS = /^(decided|done)\b/i;
// A first STATUS line that says the card was decided or built outranks hold prose in its body, written before the build.
const SETTLED_STATUS = /^(DONE|DECIDED|RETIRED|BUILT|PR open|PR pending)\b/i;
// A card whose own text says it shipped inside a planning or spec PR (T-0910): its deliverables are on main.
const DELIVERED_LINE = /\bDelivered with the (?:\S+ ){0,3}(?:planning|plan|spec|specs|scoping) PR\b/i;
// A card whose work is already on a branch or in a PR: its files are taken, and it is not ready again.
const BUILT_STATUS = /^(built|PR open|PR pending)\b/i;

const SHARED_PREFIXES = ['db/migrations/'];
const SHARED_FILES = ['contracts/openapi.yaml', 'apps/api/src/routes.ts', 'apps/api/src/app.ts', 'packages/sdk/src/client.ts', 'docs/ops/autopilot-log.md'];

function num(id) {
  return Number(id.slice(2));
}
function idOf(n) {
  return `T-${String(n).padStart(4, '0')}`;
}

/** Split on commas that are not inside parentheses. */
function splitTop(text) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  return parts;
}

function parseAfter(reqLine) {
  const found = new Set();
  const re = /\bafter\s+([^;()·]*)/g;
  let m;
  while ((m = re.exec(reqLine)) !== null) {
    const seg = m[1];
    const tok = /(T-\d{4})(?:\.\.(T-\d{4}))?/g;
    let t;
    while ((t = tok.exec(seg)) !== null) {
      if (t[2]) {
        for (let n = num(t[1]); n <= num(t[2]); n += 1) found.add(idOf(n));
      } else found.add(t[1]);
    }
  }
  return [...found].sort();
}

// A first STATUS line that starts with SLICED names its children after "into": `into T-a to T-b`, `into T-a, T-b and T-c`
// or `into six build cards: [T-a](T-a.md), ...`. The list ends at the first sentence end, `;` or ` (`.
const SLICED_STATUS = /^SLICED\b/;
const CHILD_RUN = 1000;

function parseSliced(status) {
  if (!SLICED_STATUS.test(status)) return null;
  const at = /\binto\b/.exec(status);
  if (!at) return { children: [], phrase: '' };
  const rest = status.slice(at.index + at[0].length);
  const end = rest.search(/\.(?:\s|$)|;| \(/);
  const segment = (end < 0 ? rest : rest.slice(0, end)).trim();
  const found = new Set();
  const tok = /(T-\d{4})(?:\s*(?:to|\.\.)\s*(T-\d{4}))?/g;
  let t;
  while ((t = tok.exec(segment)) !== null) {
    if (t[2] && num(t[2]) >= num(t[1]) && num(t[2]) - num(t[1]) < CHILD_RUN) {
      for (let n = num(t[1]); n <= num(t[2]); n += 1) found.add(idOf(n));
    } else {
      found.add(t[1]);
      if (t[2]) found.add(t[2]);
    }
  }
  return { children: [...found].sort(), phrase: `into ${clipPhrase(segment)}` };
}

const clipPhrase = (t) => (t.length > 60 ? `${t.slice(0, 59)}…` : t);

export function parseCard(text, warn = () => {}) {
  const lines = text.split(/\r?\n/);
  const head = /^#\s+(?:T-)?(T-\d{4})\s+((?:\[[^\]]*\]\s*)*)(.*)$/.exec(lines[0] ?? '');
  if (!head) throw new Error(`not a card: ${(lines[0] ?? '').slice(0, 60)}`);
  const marks = [...head[2].matchAll(/\[([^\]]*)\]/g)].map((x) => x[1]);
  const reqLine = lines.find((l) => l.startsWith('REQ:')) ?? '';
  const statusLine = lines.find((l) => /^STATUS\b/.test(l));
  const filesLine = lines.find((l) => l.startsWith('Files:'));
  let status = '';
  if (statusLine) status = statusLine.replace(/^STATUS\s*(?:\([^)]*\))?\s*:?\s*/, '').trim();
  // The first STATUS line wins: the cards put the newest decision on top. Later lines are history, kept for --why.
  const laterStatus = lines.filter((l) => /^STATUS\b/.test(l)).length - (statusLine ? 1 : 0);
  let files = null;
  if (filesLine) {
    files = splitTop(filesLine.slice('Files:'.length))
      .map((e) => e.replace(/\([^)]*\)/g, '').replace(/`/g, '').trim().replace(/[.;]$/, ''))
      .filter((e) => e !== '')
      .flatMap((e) => {
        if (!/\s/.test(e)) return [e];
        // Prose in a Files entry: keep the path-like tokens (a "/" or a file extension), warn about the rest.
        const tokens = e.split(/[\s,;:]+/).map((t) => t.replace(/[.;:,]+$/, '')).filter((t) => t !== '' && t.toLowerCase() !== 'and');
        const paths = tokens.filter((t) => t.includes('/') || /\.[A-Za-z0-9]+$/.test(t));
        const rest = tokens.filter((t) => !paths.includes(t));
        warn(`${head[1]}: Files entry "${e.replace(/\s+/g, ' ')}" has whitespace; kept ${paths.length ? paths.join(', ') : 'nothing'}${rest.length ? `, ignored ${rest.join(' ')}` : ''}`);
        return paths;
      });
  }
  // null when the first STATUS line does not start with SLICED, [] when it names no child; a card is never its own child.
  const sliced = parseSliced(status);
  if (sliced !== null) sliced.children = sliced.children.filter((k) => k !== head[1]);
  return {
    id: head[1],
    title: head[3].trim(),
    parallel: marks.includes('P'),
    module: marks.find((x) => x !== 'P') ?? '',
    after: parseAfter(reqLine),
    files,
    status,
    children: sliced === null ? null : sliced.children,
    slicedPhrase: sliced === null ? '' : sliced.phrase,
    laterStatus,
    body: lines.slice(1).filter((l) => !/^STATUS\b/.test(l)).join('\n'),
    delivered: lines.some((l) => !/^STATUS\b/.test(l) && DELIVERED_LINE.test(l)),
    index: '',
  };
}

/** The Status cell of every `| [T-NNNN](…) | … | status |` row of specs/tasks/README.md, by card id. */
export function parseIndex(text) {
  const rows = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\|\s*\[(T-\d{4})\]/.exec(line);
    if (!m) continue;
    const cells = line.split('|').map((x) => x.trim());
    rows.set(m[1], cells[cells.length - 2] ?? '');
  }
  return rows;
}

function firstMatches(text, rules, source) {
  const found = [];
  const seen = new Set();
  for (const [category, re] of rules) {
    if (seen.has(category)) continue;
    const m = re.exec(text);
    if (m) {
      seen.add(category);
      found.push({ source, category, phrase: m[0] });
    }
  }
  return found;
}

/** The prose status of a card: { status, evidence: [{ source, category, phrase }] }. Deterministic, no I/O. */
export function classify(card) {
  const evidence = [
    ...firstMatches(card.status ?? '', STATUS_RULES, 'STATUS'),
    ...firstMatches(card.title ?? '', TITLE_RULES, 'title'),
    ...(SETTLED_STATUS.test(card.status ?? '') ? [] : firstMatches(card.body ?? '', BODY_RULES, 'body')),
    ...firstMatches(card.index ?? '', INDEX_RULES, 'README'),
  ];
  let status = CATEGORIES.find((c) => evidence.some((e) => e.category === c)) ?? 'ready';
  // A parent sliced into named children is judged by its children, whatever its "Was:" tail still says; "folded into" stays superseded.
  if (status !== 'superseded' && (card.children ?? []).length > 0) {
    status = 'sliced';
    evidence.unshift({ source: 'STATUS', category: 'sliced', phrase: `SLICED ${card.slicedPhrase ?? ''}`.trim() });
  }
  return { status, evidence };
}

export function loadCards(dir, warn = () => {}) {
  const files = readdirSync(dir);
  const index = files.includes('README.md') ? parseIndex(readFileSync(join(dir, 'README.md'), 'utf8')) : new Map();
  return files
    .filter((f) => /^T-\d{4}\.md$/.test(f))
    .sort()
    .map((f) => {
      const c = parseCard(readFileSync(join(dir, f), 'utf8'), warn);
      c.index = index.get(c.id) ?? '';
      c.classification = classify(c);
      return c;
    });
}

const TAG_RUN = /((?:\s*\[T-\d{4}\])+)(?:\s*\(#\d+\))?\s*$/;
// A merge that only writes, scopes or slices cards builds nothing: its tags must not mark the cards done.
const SPEC_TYPE = /^spec(?:\([^)]*\))?!?:/i;
const SPEC_DOCS = /^docs\((?:specs?|tasks|cards|plan)\)!?:/i;
const SPEC_DESCRIPTION = /^(?:scope|slice|record the deferred scope)\s/i;

/** The cards named by the run of [T-NNNN] tags that ends a merge subject, or null. A range [T-0091..T-0098] is no tag. */
function trailingTags(subject) {
  const m = TAG_RUN.exec(subject);
  return m ? [...m[1].matchAll(/T-\d{4}/g)].map((x) => x[0]) : null;
}

/** Is this a spec, scoping or slicing subject (so it proves no card was built)? */
function isSpecSubject(subject) {
  if (SPEC_TYPE.test(subject) || SPEC_DOCS.test(subject)) return true;
  const description = /^[A-Za-z]+(?:\([^)]*\))?!?:\s*(.*)$/.exec(subject)?.[1] ?? subject;
  return SPEC_DESCRIPTION.test(description);
}

/** Card id to the PR numbers of its merges: the trailing [T-NNNN] tags of a subject (optionally followed by (#N)), minus spec merges. */
export function mergesFromLog(log) {
  const merges = new Map();
  for (const line of String(log ?? '').split(/\r?\n/)) {
    const ids = trailingTags(line);
    if (!ids || isSpecSubject(line)) continue;
    const pr = /\(#(\d+)\)\s*$/.exec(line);
    for (const id of ids) {
      if (!merges.has(id)) merges.set(id, []);
      if (pr) merges.get(id).push(Number(pr[1]));
    }
  }
  return merges;
}

/** Cards cited by the trailing [T-NNNN] tags of a merge subject (optionally followed by (#N)), minus spec merges. */
export function doneFromLog(log) {
  return new Set(mergesFromLog(log).keys());
}

// A STATUS or README cell that still says the PR is not merged: "PR pending", "PR open", or a draft reference "(#N, draft".
// Only the text before a "Was:" tail counts: the tail is history.
const STALE_PHRASE = /\bPR (?:pending|open)\b|\(#\d+,\s*draft\b/i;

function stalePhrase(text) {
  const m = STALE_PHRASE.exec(String(text ?? '').split(/\bWas:/i)[0]);
  return m ? m[0] : null;
}

/** The cards whose merge is in the log while their first STATUS line or README cell still says the PR is pending, open or a draft. */
export function staleCards(cards, merges) {
  const stale = [];
  for (const c of cards) {
    const prs = merges.get(c.id);
    if (!prs) continue;
    const hits = [['STATUS', c.status], ['README', c.index]].flatMap(([source, text]) => {
      const phrase = stalePhrase(text);
      return phrase === null ? [] : [{ source, phrase }];
    });
    if (hits.length > 0) stale.push({ id: c.id, hits, pr: prs.length > 0 ? Math.min(...prs) : null });
  }
  return stale;
}

/** How many subjects end in a [T-NNNN] tag run (spec merges included): a measure of how much history the log holds. */
export function taggedSubjects(log) {
  return String(log ?? '').split(/\r?\n/).filter((l) => trailingTags(l) !== null).length;
}

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i += 1;
        if (glob[i + 1] === '/') {
          i += 1;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function normal(p) {
  const q = p.replace(/^\.\//, '');
  return q.endsWith('/') ? `${q}**` : q;
}

/** Could some file match both the glob and the path (read as a file or as a directory)? Segment by segment. */
function globVsPath(glob, path) {
  const gs = glob.split('/');
  const ps = path.split('/');
  for (let i = 0; ; i += 1) {
    if (i < gs.length && gs[i] === '**') return true;
    if (i >= gs.length || i >= ps.length) return true; // one side ended on a matching directory
    if (!globToRegExp(gs[i]).test(ps[i])) return false;
  }
}

export function filesOverlap(a, b) {
  const x = normal(a);
  const y = normal(b);
  if (x === y) return true;
  const gx = /[*?]/.test(x);
  const gy = /[*?]/.test(y);
  // A path without a glob may name a directory: `packages/x` covers `packages/x/a.ts`.
  if (!gx && !gy) return y.startsWith(`${x}/`) || x.startsWith(`${y}/`);
  if (gx && !gy) return globVsPath(x, y);
  if (gy && !gx) return globVsPath(y, x);
  // Two globs: overlap unless their literal directory prefixes diverge (conservative).
  const px = x.slice(0, x.search(/[*?]/));
  const py = y.slice(0, y.search(/[*?]/));
  return px.startsWith(py) || py.startsWith(px);
}

function sharedKey(p) {
  const q = normal(p);
  const literal = q.search(/[*?]/) < 0 ? q : q.slice(0, q.search(/[*?]/));
  for (const pre of SHARED_PREFIXES) if (literal.startsWith(pre) || (literal !== '' && pre.startsWith(literal))) return pre;
  return SHARED_FILES.find((f) => f === q || f.startsWith(`${q}/`) || (/[*?]/.test(q) && globVsPath(q, f))) ?? null;
}

function lanePaths(card) {
  const own = `specs/tasks/${card.id}.md`;
  return (card.files ?? []).filter((f) => f !== own && f !== 'specs/tasks/README.md');
}

function conflict(a, b) {
  const pa = lanePaths(a);
  const pb = lanePaths(b);
  const sa = new Set(pa.map(sharedKey).filter(Boolean));
  for (const k of pb.map(sharedKey)) if (k && sa.has(k)) return `shared ${k}`;
  for (const x of pa) for (const y of pb) if (filesOverlap(x, y)) return `${x} overlaps ${y}`;
  return null;
}

/** Strongly connected groups that are a real cycle (two or more cards, or a card after itself). */
function cycles(cards) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const found = [];
  let counter = 0;
  const visit = (id) => {
    index.set(id, counter);
    low.set(id, counter);
    counter += 1;
    stack.push(id);
    onStack.add(id);
    for (const next of byId.get(id).after) {
      if (!byId.has(next)) continue;
      if (!index.has(next)) {
        visit(next);
        low.set(id, Math.min(low.get(id), low.get(next)));
      } else if (onStack.has(next)) low.set(id, Math.min(low.get(id), index.get(next)));
    }
    if (low.get(id) === index.get(id)) {
      const group = [];
      let top;
      do {
        top = stack.pop();
        onStack.delete(top);
        group.push(top);
      } while (top !== id);
      if (group.length > 1 || byId.get(id).after.includes(id)) found.push(group.sort());
    }
  };
  for (const c of cards) if (!index.has(c.id)) visit(c.id);
  return found;
}

export function analyse(cards, { log = '', inFlight = [], assumeDone = [], max = 3, warn = () => {} } = {}) {
  const known = new Set(cards.map((c) => c.id));
  const merges = mergesFromLog(log);
  const merged = new Set(merges.keys());
  // Closure starts only from cards that were really built: merged, STATUS DONE, or assumed. A RETIRED or
  // DECIDED card was never built, so its `after` proves nothing about the cards before it.
  const seeds = new Set(cards.filter((c) => merged.has(c.id) || /^DONE\b/.test(c.status)).map((c) => c.id));
  for (const id of assumeDone) {
    if (known.has(id)) seeds.add(id);
    else warn(`--assume-done ${id}: no such card`);
  }
  const explicit = new Set([...seeds, ...cards.filter((c) => DONE_STATUS.test(c.status)).map((c) => c.id)]);

  // A cycle fully inside done cards is history; one that touches an open card is an error.
  for (const group of cycles(cards)) {
    if (group.some((id) => !explicit.has(id))) throw new Error(`dependency cycle: ${group.join(' -> ')} -> ${group[0]}`);
  }

  // Closure: a done card that is `after X` means X was done, whatever its subject said.
  const byId = new Map(cards.map((c) => [c.id, c]));
  const done = new Set(explicit);
  const inferredDone = [];
  const queue = [...seeds];
  while (queue.length > 0) {
    for (const a of byId.get(queue.pop())?.after ?? []) {
      if (known.has(a) && !done.has(a)) {
        done.add(a);
        inferredDone.push(a);
        queue.push(a);
      }
    }
  }
  inferredDone.sort();

  // Prose-only done (decided, done, delivered with a planning PR): accepted when the README row holds nothing and every
  // `after` card is done; repeated, because one such card can unblock the next.
  // A parent sliced into named children is done when every child is (log, DONE, or prose-done); a child that is itself a
  // sliced parent resolves in a later pass of the same loop.
  const delivered = [];
  const slicedDone = [];
  const slicedParents = cards.filter((c) => classify(c).status === 'sliced');
  // A SLICED line that names no child stays as it was; it is worth a warning only while the card is open.
  for (const c of cards) {
    if (c.children?.length === 0 && !merged.has(c.id) && !done.has(c.id)) warn(`${c.id}: STATUS says SLICED but names no child card (no "into T-a to T-b"); kept as today`);
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const p of slicedParents) {
      if (done.has(p.id) || !p.children.every((k) => done.has(k))) continue;
      done.add(p.id);
      slicedDone.push(p.id);
      changed = true;
    }
    for (const c of cards) {
      const viaStatus = SOFT_DONE_STATUS.test(c.status) && !DONE_STATUS.test(c.status);
      if (done.has(c.id) || !(viaStatus || c.delivered)) continue;
      if (classify({ index: c.index }).status !== 'ready' || !c.after.every((a) => done.has(a))) continue;
      done.add(c.id);
      if (!viaStatus) delivered.push(c);
      changed = true;
    }
  }
  delivered.sort((a, b) => a.id.localeCompare(b.id));
  slicedDone.sort();

  const flying = new Set();
  for (const id of inFlight) {
    if (known.has(id)) flying.add(id);
    else warn(`--in-flight ${id}: no such card`);
  }
  const built = new Set(cards.filter((c) => !done.has(c.id) && BUILT_STATUS.test(c.status)).map((c) => c.id));
  const running = cards.filter((c) => (flying.has(c.id) || built.has(c.id)) && !done.has(c.id));

  const ready = [];
  const blocked = [];
  const held = [];
  for (const c of cards) {
    if (done.has(c.id)) continue;
    const { status, evidence } = classify(c);
    if (status === 'sliced') {
      const open = c.children.filter((k) => !done.has(k)).map((k) => (known.has(k) ? k : `${k} (no such card)`));
      const top = evidence.find((e) => e.category === status);
      held.push({ id: c.id, status, phrase: top.phrase, source: top.source, reason: `sliced: ${open.join(', ')} not done` });
      continue;
    }
    if (status !== 'ready') {
      const top = evidence.find((e) => e.category === status);
      const reason = `${status}: "${top.phrase}" in ${top.source}`;
      (status === 'blocked' ? blocked : held).push({ id: c.id, status, phrase: top.phrase, source: top.source, reason });
      continue;
    }
    const open = c.after.filter((a) => !done.has(a));
    let reason = null;
    if (flying.has(c.id)) reason = 'in flight';
    else if (built.has(c.id)) reason = 'in flight (STATUS says built or PR open)';
    else if (open.length > 0) reason = `after ${open.map((a) => (known.has(a) ? a : `${a} (no such card)`)).join(', ')} not done`;
    if (reason) blocked.push({ id: c.id, reason });
    else ready.push(c);
  }

  // Running cards hold their files: a new lane may not collide with them.
  const lanes = [];
  for (const c of ready) {
    if (lanes.length >= max) break;
    if (c.files === null || c.files.length === 0) continue;
    if (running.every((r) => conflict(r, c) === null) && lanes.every((l) => conflict(l, c) === null)) lanes.push(c);
  }
  return { ready, lanes, blocked, held, delivered, inferredDone, slicedDone, stale: staleCards(cards, merges), done, cardIds: known };
}

function brief(c) {
  return { id: c.id, parallel: c.parallel, module: c.module, title: c.title, files: c.files };
}

const clip = (t, n = 160) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

const cardExists = (result, id) => result.cardIds.has(id);

/** `STATUS  "PR pending"  merged as (#12)`: the stale evidence of one card, with its id first when `withId` is set. */
function staleLine(s, withId = true) {
  const phrases = [...new Set(s.hits.map((h) => h.phrase))].map((p) => `"${p}"`).join(', ');
  const sources = s.hits.map((h) => h.source).join('+');
  const merged = s.pr === null ? 'merged (no PR number)' : `merged as (#${s.pr})`;
  return withId ? `${s.id}  ${sources}  ${phrases}  ${merged}` : `${sources} ${phrases}, ${merged}`;
}

/** The classification evidence for one card, and where it ended up in this run. */
function why(card, result) {
  const k = classify(card);
  const where = result.delivered.some((c) => c.id === card.id)
    ? 'delivered (its text says it shipped with a merged PR)'
    : result.ready.some((c) => c.id === card.id)
      ? result.lanes.some((c) => c.id === card.id) ? 'ready, in the lanes' : 'ready'
      : (result.blocked.find((b) => b.id === card.id) ?? result.held.find((h) => h.id === card.id))?.reason ?? 'done';
  const out = [`${card.id}: ${k.status}${where.startsWith('delivered') ? ' (prose classification; the card itself is delivered)' : ''}`, `title: ${clip(card.title)}`];
  out.push(`STATUS: ${card.status === '' ? '(no STATUS line)' : clip(card.status)}${card.laterStatus > 0 ? ` (first STATUS line wins; ${card.laterStatus} later STATUS line${card.laterStatus === 1 ? '' : 's'} ignored)` : ''}`);
  out.push(`README: ${card.index === '' ? '(no index row)' : clip(card.index)}`);
  out.push('evidence:');
  if (k.evidence.length === 0) out.push('  none: no hold phrase in the STATUS line, the title prefix or the README row');
  for (const e of k.evidence) out.push(`  ${e.source.padEnd(6)} ${e.category.padEnd(11)} "${e.phrase}"`);
  out.push(`after: ${card.after.length === 0 ? 'none' : card.after.join(', ')}`);
  const stale = result.stale.find((s) => s.id === card.id);
  out.push(`stale: ${stale ? staleLine(stale, false) : 'no'}`);
  if (k.status === 'sliced') {
    out.push('sliced into:');
    for (const child of card.children) out.push(`  ${child} ${!result.done.has(child) && !cardExists(result, child) ? '(no such card)' : result.done.has(child) ? 'done' : 'not done'}`);
  }
  out.push(`this run: ${where}`);
  return out.join('\n');
}

/** The text a command prints and its exit code: 1 only for `stale --check` with a stale card. */
export function run(argv, warn = (m) => process.stderr.write(`graph: ${m}\n`)) {
  const opts = parseArgs(argv);
  const log = readLog(opts, warn);
  const cards = loadCards(opts.tasks, warn);
  const result = analyse(cards, { log, inFlight: opts.inFlight, assumeDone: opts.assumeDone, max: opts.max, warn });
  if (opts.why !== null) {
    const card = cards.find((c) => c.id === opts.why);
    if (!card) throw new Error(`--why ${opts.why}: no such card`);
    return { out: why(card, result), code: 0 };
  }
  if (opts.command === 'stale') {
    const code = opts.check && result.stale.length > 0 ? 1 : 0;
    if (opts.json) return { out: JSON.stringify(result.stale, null, 2), code };
    return { out: [`stale (${result.stale.length}):`, ...result.stale.map((s) => staleLine(s))].join('\n'), code };
  }
  if (opts.json) {
    return { out: JSON.stringify({ ready: result.ready.map(brief), lanes: result.lanes.map(brief), blocked: result.blocked, held: result.held, delivered: result.delivered.map((c) => c.id), inferredDone: result.inferredDone }, null, 2), code: 0 };
  }
  const title = new Map(cards.map((c) => [c.id, c.title]));
  const line = (e) => `${e.id} ${e.reason}  ${clip(title.get(e.id) ?? '', 70)}`;
  if (opts.command === 'blocked') return { out: [`blocked (${result.blocked.length}):`, ...result.blocked.map(line)].join('\n'), code: 0 };
  if (opts.command === 'held') return { out: [`held (${result.held.length}):`, ...result.held.map(line)].join('\n'), code: 0 };
  const row = (c) => `${c.id}${c.parallel ? ' [P]' : '    '} ${c.module.padEnd(7)} ${c.title}`;
  const out = [`ready (${result.ready.length}):`, ...result.ready.map(row)];
  if (opts.command === 'lanes') out.push('', `lanes (max ${opts.max}):`, ...result.lanes.map(row));
  out.push('', `blocked: ${result.blocked.length} (run \`blocked\`)`, `held: ${result.held.length} (superseded, needs-owner, scoping, deferred, sliced; run \`held\`)`);
  out.push(`delivered (${result.delivered.length}): ${result.delivered.map((c) => c.id).join(' ')}`);
  out.push(`inferred done (${result.inferredDone.length}): ${result.inferredDone.join(' ')}`);
  return { out: out.join('\n'), code: 0 };
}

export function main(argv, warn) {
  return run(argv, warn).out;
}

const USAGE = 'usage: graph.mjs ready|lanes|blocked|held|stale [--check] [--why T-NNNN] [--tasks dir] [--git-log file|-] [--allow-shallow] [--in-flight T-NNNN...] [--assume-done T-NNNN...] [--max n] [--json]';

function parseArgs(argv) {
  const flagFirst = argv[0]?.startsWith('--');
  const opts = { command: flagFirst ? 'ready' : argv[0], why: null, tasks: 'specs/tasks', gitLog: null, allowShallow: false, inFlight: [], assumeDone: [], max: 3, json: false, check: false };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || (v.startsWith('--') && v !== '-')) throw new Error(`${flag} needs a value`);
    return v;
  };
  const ids = (i, flag, into) => {
    let n = 0;
    while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      for (const id of argv[i + 1].split(/[,\s]+/).filter(Boolean)) {
        if (!ID.test(id)) throw new Error(`${flag} wants card ids like T-0001, got ${id}`);
        into.push(id);
      }
      i += 1;
      n += 1;
    }
    if (n === 0) throw new Error(`${flag} needs at least one card id`);
    return i;
  };
  for (let i = flagFirst ? 0 : 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--check') opts.check = true;
    else if (a === '--allow-shallow') opts.allowShallow = true;
    else if (a === '--why') {
      opts.why = value(i++, a);
      if (!ID.test(opts.why)) throw new Error(`--why wants a card id like T-0001, got ${opts.why}`);
    } else if (a === '--tasks') opts.tasks = value(i++, a);
    else if (a === '--git-log') opts.gitLog = value(i++, a);
    else if (a === '--max') opts.max = Number(value(i++, a));
    else if (a === '--in-flight') i = ids(i, a, opts.inFlight);
    else if (a === '--assume-done') i = ids(i, a, opts.assumeDone);
    else throw new Error(`unknown argument ${a}\n${USAGE}`);
  }
  if (!['ready', 'lanes', 'blocked', 'held', 'stale'].includes(opts.command)) throw new Error(USAGE);
  if (opts.check && opts.command !== 'stale') throw new Error(`--check belongs to the stale command\n${USAGE}`);
  if (!Number.isInteger(opts.max) || opts.max < 1) throw new Error('--max must be a positive integer');
  return opts;
}

function git(args) {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/** The merge subjects to judge "done" by, with loud warnings when they cannot be trusted. */
export function readLog(opts, warn) {
  const shallow = git(['rev-parse', '--is-shallow-repository'])?.trim();
  let log;
  if (opts.gitLog !== null) {
    log = readFileSync(opts.gitLog === '-' ? 0 : opts.gitLog, 'utf8');
  } else if (shallow === undefined) {
    warn('WARNING: no --git-log and not inside a git repository: only STATUS lines mark cards done, so `ready` is inflated. Pass `git log --format=%s origin/main`.');
    return '';
  } else {
    if (shallow === 'true' && !opts.allowShallow) {
      throw new Error('this repository is a shallow clone, so merged cards are hidden and `ready` would be wrong. Run `git fetch --unshallow`, pass --git-log, or pass --allow-shallow.');
    }
    log = git(['log', '--format=%s', git(['rev-parse', '--verify', '-q', 'origin/main']) === null ? 'HEAD' : 'origin/main']) ?? '';
  }
  if (shallow === 'true') warn('WARNING: shallow clone: merged cards are hidden and `ready` is inflated.');
  const tagged = taggedSubjects(log);
  if (tagged < 10) warn(`WARNING: the git log has only ${tagged} subject(s) ending in [T-NNNN]; merged cards are probably missing and \`ready\` is inflated.`);
  return log;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { out, code } = run(process.argv.slice(2));
    process.stdout.write(`${out}\n`);
    process.exitCode = code;
  } catch (e) {
    process.stderr.write(`graph: ${e.message}\n`);
    process.exit(1);
  }
}
