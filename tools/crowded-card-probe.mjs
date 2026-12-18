#!/usr/bin/env node
// Crowded sandbox card probe (T-1683): issues one per-diem digital card on the Crowded SANDBOX, reads its shape, freezes and
// unfreezes it, with --lost reports it lost and watches for a replacement card, and tries a fixed list of provisioning sub-routes
// (GET only). Run by a person on the desktop (handoff/desktop/T-1683-crowded-card-probe.md), never from CI and never from an agent
// session. Plain node, no dependency, plain fetch (the adapters are TypeScript sources the PC cannot be relied on to load).
//
//   $env:CROWDED_CARD_PROBE = '1'
//   node tools/crowded-card-probe.mjs [--check] [--lost] [--name <word>]
//
// Environment (names only are ever printed): CROWDED_CARD_PROBE (the gate, must be 1), CROWDED_SANDBOX_TOKEN, CROWDED_SANDBOX_CHAPTER_ID,
// CROWDED_BASE_URL (unset, or the sandbox base URL; anything else is refused before a request).
// Writes, the whole list: at most one contact, one per-diem account with one digital card (both replay-safe), one freeze and one
// unfreeze, and with --lost one report-lost on the probe's own card. No DELETE, close, report-stolen, payment or PATCH.
// Output is id-free by construction: only key names, status-like words, HTTP statuses and error types are printed, and every line
// passes redact() before it is written.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

// The value of SANDBOX_BASE_URL in packages/adapters/src/crowded/client.ts (a test asserts they are equal).
export const SANDBOX_BASE_URL = 'https://sandbox-api.crowdedfinance.com/api/v1';
const STATUS_KEYS = ['status', 'pinStatus', 'type', 'depositProduct', 'accountCreated', 'cardCreated'];
const ID_KEY = /(id|Id)$|^last4|^expiration|^(accountNumber|routingNumber|cardNumber|pan|cvv)$/;
const WALLET_LIKE = /wallet|token|provision|apple|google|pay|device|dpan/i;
const SUBS = ['provisioning', 'wallet', 'tokens', 'digital-wallet', 'push-provisioning'];
const POST_ALLOWED = [/^chapters\/[^/]+\/(contacts|accounts)$/, /^chapters\/[^/]+\/cards\/[^/]+\/(freeze|unfreeze)$/];
const LOST_ALLOWED = /^chapters\/[^/]+\/cards\/[^/]+\/report-lost$/;
/** The whole request allowlist: any GET, and POST to exactly the contact, account, freeze and unfreeze paths (report-lost only with --lost). */
export const allowed = (method, path, lost = false) => method === 'GET' || (method === 'POST' && (POST_ALLOWED.some((p) => p.test(path)) || (lost && LOST_ALLOWED.test(path))));
/** An id taken from a vendor answer goes into a path or a body only when it is a plain word (the chapter id has the same rule). */
export const safeId = (v) => (typeof v === 'string' || typeof v === 'number') && /^[\w-]{1,64}$/.test(String(v));
const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A UUID v4 derived from the probe name, so a re-run sends the same account idempotency key. */
export function probeKey(name) {
  const b = createHash('sha256').update(`zuz-card-probe:${String(name).toLowerCase()}`).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Sorted key paths, names only, to depth 3; arrays add `[]` (`items[].accountId`). */
export function keyPaths(value, depth = 3) {
  const out = new Set();
  const word = (k) => (/^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(k) ? k : '<key>');
  const walk = (x, prefix, d) => {
    if (Array.isArray(x)) return x.forEach((e) => walk(e, `${prefix}[]`, d));
    if (!isObj(x) || d >= depth) return;
    for (const [k, v] of Object.entries(x)) {
      const p = prefix ? `${prefix}.${word(k)}` : word(k);
      out.add(p);
      walk(v, p, d + 1);
    }
  };
  walk(value, '', 0);
  return [...out].sort();
}

/** Remember every value an id-like or card-data field holds, so redact() can remove it from any line. */
export function collectSeen(value, seen) {
  if (Array.isArray(value)) return value.forEach((e) => collectSeen(e, seen));
  if (!isObj(value)) return;
  for (const [k, v] of Object.entries(value)) {
    if (ID_KEY.test(k) && (typeof v === 'string' || typeof v === 'number')) seen.add(String(v));
    collectSeen(v, seen);
  }
}

export function redact(line, seen) {
  let s = String(line);
  for (const v of [...seen].filter((x) => x.length >= 3).sort((a, b) => b.length - a.length)) s = s.split(v).join('<redacted>');
  return s.replace(/\d{4,}/g, '<redacted>');
}

/** A value is printed only when it is a boolean or a short word (letters, `_`, `-`, no digit); else `<value>`. */
export const printWord = (v) => (typeof v === 'boolean' ? String(v) : typeof v === 'string' && /^[A-Za-z_-]{1,32}$/.test(v) ? v : '<value>');
const statusFields = (o) => (isObj(o) ? STATUS_KEYS.filter((k) => k in o).map((k) => `${k}=${printWord(o[k])}`).join(' ') : '');
const listOf = (body) => (Array.isArray(body?.data) ? body.data : Array.isArray(body?.data?.data) ? body.data.data : []);
const totalOf = (body) => body?.data?.meta?.pagination?.total ?? body?.meta?.pagination?.total;
const counts = (items, f) => {
  const m = new Map();
  for (const i of items) m.set(f(i), (m.get(f(i)) ?? 0) + 1);
  return [...m].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, n]) => `${k}=${n}`).join(' ') || 'none';
};

export function baseVerdict(env) {
  const raw = env.CROWDED_BASE_URL;
  const base = (raw === undefined || raw === '' ? SANDBOX_BASE_URL : raw).replace(/\/$/, '');
  return base === SANDBOX_BASE_URL ? base : undefined;
}

export async function main(argv, env, { fetch, sleep, out }) {
  const seen = new Set();
  const emit = (line) => out(redact(line, seen));
  const lost = argv.includes('--lost');
  const ni = argv.indexOf('--name');
  const name = ni >= 0 ? argv[ni + 1] ?? '' : 'zuzcardprobe';
  const base = baseVerdict(env);
  const token = env.CROWDED_SANDBOX_TOKEN || '';
  const chapter = env.CROWDED_SANDBOX_CHAPTER_ID || '';
  if (token) seen.add(token);
  if (chapter) seen.add(chapter);
  const gate = env.CROWDED_CARD_PROBE === '1';

  if (argv.includes('--check')) {
    emit(`CROWDED_SANDBOX_TOKEN: ${token ? 'set' : 'missing'}`);
    emit(`CROWDED_SANDBOX_CHAPTER_ID: ${chapter ? 'set' : 'missing'}`);
    emit(`gate: ${gate ? 'on' : 'off'}`);
    emit(base ? 'base URL: sandbox ok' : 'base URL: refused (not the Crowded sandbox)');
    return base ? 0 : 2;
  }
  if (!gate) {
    emit('crowded card probe: skipped (CROWDED_CARD_PROBE is not 1); nothing sent');
    return 0;
  }
  if (!base) {
    emit('refused: CROWDED_BASE_URL is not the Crowded sandbox; nothing sent');
    return 2;
  }
  if (!/^[A-Za-z]{1,32}$/.test(name)) {
    emit('refused: --name must be letters only; nothing sent');
    return 2;
  }
  if (!token || !chapter || !/^[\w-]{1,64}$/.test(chapter)) {
    emit('refused: CROWDED_SANDBOX_TOKEN and CROWDED_SANDBOX_CHAPTER_ID must be set (the chapter id a plain word); nothing sent');
    return 2;
  }

  // ---- the one place a request is made --------------------------------------------------------------------------------
  const ch = `chapters/${chapter}`;
  let sent = 0;
  async function call(method, path, query = {}, body) {
    if (!allowed(method, path, lost)) throw new Error('method or path not allowed');
    if (sent++ > 0) await sleep(1000);
    const qs = Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&');
    let res;
    try {
      res = await fetch(`${base}/${path}${qs ? `?${qs}` : ''}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'manual',
        signal: globalThis.AbortSignal.timeout(20000),
      });
    } catch (e) {
      return { status: 0, ok: false, body: undefined, net: printWord(e?.name) };
    }
    if (res.status >= 300 && res.status < 400) return { status: res.status, ok: false, body: undefined };
    let parsed;
    try {
      parsed = await res.json();
    } catch {
      parsed = undefined;
    }
    collectSeen(parsed, seen);
    return { status: res.status, ok: res.ok, body: parsed };
  }
  const describe = (r) => (r.net ? `network error: ${r.net}` : `HTTP ${r.status}${r.ok ? '' : ` type=${printWord(r.body?.type)}${typeof r.body?.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(r.body.code) ? ` code=${r.body.code}` : ''}`}`);
  async function listAll(path, query = {}) {
    const items = [];
    let last;
    for (let offset = 0, page = 0; page < 20; page++) {
      last = await call('GET', path, { ...query, 'pagination[limit]': 100, 'pagination[offset]': offset });
      if (!last.ok) return { ok: false, items, res: last };
      const got = listOf(last.body);
      items.push(...got);
      offset += got.length;
      const total = totalOf(last.body);
      if (got.length === 0 || (typeof total === 'number' ? offset >= total : got.length < 100)) break;
    }
    return { ok: true, items, res: last };
  }

  // ---- reporting ------------------------------------------------------------------------------------------------------
  const summary = [];
  const pending = [];
  let failed = false;
  const verdict = (n, label, v) => {
    const line = `step ${n} ${label}: ${v}`;
    emit(line);
    summary.push(line, ...pending.splice(0));
    if (v === 'fail') failed = true;
  };
  const detail = (line, keep = false) => {
    emit(`  ${line}`);
    if (keep) pending.push(`  ${line}`);
  };
  const guard = async (n, label, f) => {
    try {
      verdict(n, label, await f());
    } catch (e) {
      detail(`internal error: ${printWord(e?.name)}`);
      verdict(n, label, 'fail');
    }
  };

  const email = `card-probe-${name.toLowerCase()}@example.com`;
  let card;
  let accountId;
  let accountCards = [];
  const unsafe = (what) => {
    detail(`${what} in the answer is not a plain id; nothing more sent`);
    return 'fail';
  };
  const cardOf = (items) => {
    const mine = items.filter((c) => isObj(c) && String(c.accountId) === accountId);
    return mine.find((c) => c.status === 'Active') ?? mine.find((c) => c.status === 'Frozen');
  };

  // 1. preflight
  await guard(1, 'preflight', async () => {
    const answers = [await call('GET', ch), await listAll(`${ch}/accounts`, { include: 'limits' }), await listAll(`${ch}/cards`, { 'filter[depositProduct][]': 'perdiem' })];
    const [c, a, k] = answers;
    detail(`chapter ${describe(c)}${c.ok ? ` ${statusFields(c.body?.data)}` : ''}`);
    detail(`accounts ${describe(a.res)}${a.ok ? ` ${counts(a.items, (i) => `${printWord(i?.product)}/${printWord(i?.status)}`)}` : ''}`);
    detail(`cards ${describe(k.res)}${k.ok ? ` ${counts(k.items, (i) => printWord(i?.status))}` : ''}`);
    const rs = [c, a.res, k.res];
    const unit = rs.some((r) => r.status === 500 && r.body?.type === 'UnitError' && /bearer/i.test(String(r.body?.message)));
    const diagnosis = unit ? 'bank link not usable (UnitError wrapping 401)' : rs.some((r) => r.body?.code === 'NOT_APPROVED') ? 'NOT_APPROVED' : rs.every((r) => r.ok) ? 'reads ok' : 'reads not ok';
    detail(`diagnosis: ${diagnosis}`, true);
    return rs.every((r) => r.ok) ? 'pass' : 'fail';
  });

  // 2. find or create
  let step2 = 'fail';
  await guard(2, 'find or create', async () => {
    let contactId;
    const found = await listAll(`${ch}/contacts`, { search: email });
    if (!found.ok) {
      detail(`contact lookup ${describe(found.res)}`);
      return 'fail';
    }
    const hit = found.items.find((c) => isObj(c) && String(c.email).toLowerCase() === email);
    if (hit) {
      if (!safeId(hit.id)) return unsafe('contact id');
      contactId = hit.id;
      detail('contact: found');
    } else if (lost) {
      detail('contact: not found');
      return 'skipped (no probe contact; run without --lost first)';
    } else {
      const r = await call('POST', `${ch}/contacts`, {}, { data: [{ firstName: 'Probe', lastName: 'Card', mobile: '5555550100', email, dateOfBirth: '1990-01-01' }] });
      const e = Array.isArray(r.body?.data) ? r.body.data[0] : undefined;
      detail(`contact create ${describe(r)}`);
      if (!r.ok || !isObj(e) || e.id === undefined || e.id === null) return 'fail';
      if (!safeId(e.id)) return unsafe('contact id');
      contactId = e.id;
      detail('contact: created');
    }
    if (!lost) {
      const r = await call('POST', `${ch}/accounts`, {}, { data: { items: [{ contactId, product: 'perdiem', withDigitalCard: true }], idempotencyKey: probeKey(name) } });
      const res = r.body?.data?.results?.[0] ?? r.body?.data;
      detail(`account create ${describe(r)} ${statusFields(res)}`.trim(), true);
      if (!r.ok || !isObj(res) || res.error === true) return 'fail';
      detail(`account keys: ${keyPaths(res).join(', ') || 'none'}`);
      if (res.accountId !== undefined && res.accountId !== null) {
        if (!safeId(res.accountId)) return unsafe('account id');
        accountId = String(res.accountId);
      }
    }
    if (accountId === undefined) {
      const accts = await listAll(`${ch}/accounts`);
      if (!accts.ok) return 'fail';
      const a = accts.items.find((x) => isObj(x) && x.product === 'perdiem' && String(x.contactId) === String(contactId));
      if (!a) return lost ? 'skipped (no probe account)' : 'fail';
      if (!safeId(a.id)) return unsafe('account id');
      accountId = String(a.id);
    }
    const cards = await listAll(`${ch}/cards`, { 'filter[depositProduct][]': 'perdiem' });
    if (!cards.ok) {
      detail(`cards ${describe(cards.res)}`);
      return 'fail';
    }
    accountCards = cards.items.filter((c) => isObj(c) && String(c.accountId) === accountId);
    card = cardOf(cards.items);
    if (card && !safeId(card.cardId ?? card.id)) {
      card = undefined;
      return unsafe('card id');
    }
    detail(card ? `card: ${printWord(card.status)}` : 'card: none live');
    step2 = 'pass';
    return 'pass';
  });
  const noCard = card ? undefined : step2 === 'pass' ? 'skipped (no live card)' : 'skipped (no card)';
  const cardPath = card ? `${ch}/cards/${encodeURIComponent(String(card.cardId ?? card.id))}` : '';
  const readCard = () => call('GET', cardPath);

  // 3. read the card
  if (lost) verdict(3, 'read the card', 'skipped (--lost)');
  else if (noCard) verdict(3, 'read the card', noCard);
  else {
    await guard(3, 'read the card', async () => {
      const r = await readCard();
      detail(`card read ${describe(r)}`);
      if (!r.ok) return 'fail';
      const d = r.body?.data;
      const paths = keyPaths(d);
      detail(`card keys: ${paths.join(', ') || 'none'}`);
      detail(`card ${statusFields(d)}`);
      const w = paths.filter((p) => WALLET_LIKE.test(p));
      detail(`wallet-like keys: ${w.length ? w.join(', ') : 'none'}`, true);
      return 'pass';
    });
  }

  // 4. freeze and unfreeze
  if (lost) verdict(4, 'freeze and unfreeze', 'skipped (--lost)');
  else if (noCard) verdict(4, 'freeze and unfreeze', noCard);
  else {
    await guard(4, 'freeze and unfreeze', async () => {
      let frozen = false;
      let unfreezeTried = false;
      const unfreeze = async () => {
        unfreezeTried = true;
        const r = await call('POST', `${cardPath}/unfreeze`);
        detail(`unfreeze ${describe(r)}`, true);
        if (r.ok) frozen = false;
        return r.ok;
      };
      const read = async (label) => {
        const r = await readCard();
        const s = r.ok ? printWord(r.body?.data?.status) : undefined;
        detail(`${label} read ${describe(r)}${r.ok ? ` status=${s}` : ''}`, true);
        return r.ok ? s : undefined;
      };
      const recover = async () => {
        if (frozen && !unfreezeTried) {
          const ok = await unfreeze();
          detail(ok ? 'recovery: card unfrozen' : 'recovery: card left Frozen', true);
        } else if (frozen) detail('recovery: card left Frozen', true);
        return 'fail';
      };
      if (card.status === 'Active') {
        const f = await call('POST', `${cardPath}/freeze`);
        detail(`freeze ${describe(f)}`, true);
        if (!f.ok) {
          if (f.status === 0 || f.status >= 500) {
            detail('freeze outcome unknown: the card may be Frozen', true);
            frozen = true;
            return recover();
          }
          return 'fail';
        }
        frozen = true;
        if ((await read('after freeze')) !== 'Frozen') return recover();
      } else {
        detail('started frozen', true);
        frozen = true;
      }
      if (!(await unfreeze())) return recover();
      const s = await read('after unfreeze');
      if (s !== 'Active') return recover();
      return 'pass';
    });
  }

  // 5. --lost
  if (!lost) verdict(5, 'report lost', 'skipped (no --lost)');
  else if (noCard) verdict(5, 'report lost', noCard);
  else {
    await guard(5, 'report lost', async () => {
      if (accountCards.some((c) => c.status === 'Lost' || c.status === 'Stolen') || accountCards.length > 1) {
        detail('the account already has a Lost card or a replacement; nothing sent', true);
        return 'skipped (already reported lost)';
      }
      const reported = String(card.cardId ?? card.id);
      const r = await call('POST', `${cardPath}/report-lost`);
      detail(`report-lost ${describe(r)} ${r.ok ? statusFields(r.body?.data) : ''}`.trim(), true);
      if (!r.ok) return 'fail';
      let replaced = false;
      for (let i = 0; i < 6 && !replaced; i++) {
        if (i > 0) await sleep(5000);
        const l = await listAll(`${ch}/cards`, { 'filter[depositProduct][]': 'perdiem' });
        if (!l.ok) {
          detail(`cards ${describe(l.res)}`);
          return 'fail';
        }
        const mine = l.items.filter((c) => isObj(c) && String(c.accountId) === accountId);
        replaced = mine.some((c) => String(c.cardId ?? c.id) !== reported);
        detail(`read ${i + 1}: ${counts(mine, (c) => `${printWord(c.status)}/${printWord(c.type)}`)} replacement=${replaced ? 'yes' : 'no'}`, true);
      }
      return 'pass';
    });
  }

  // 6. provisioning discovery
  if (lost) verdict(6, 'provisioning discovery', 'skipped (--lost)');
  else if (noCard) verdict(6, 'provisioning discovery', noCard);
  else {
    await guard(6, 'provisioning discovery', async () => {
      for (const sub of SUBS) {
        const r = await call('GET', `${cardPath}/${sub}`);
        detail(`${sub}: ${describe(r)}${r.ok ? ` keys: ${keyPaths(r.body?.data).join(', ') || 'none'}` : ''}`, true);
      }
      return 'pass';
    });
  }

  // 7. summary
  emit('step 7 summary: ' + (failed ? 'fail' : 'pass'));
  emit('--- card probe summary ---');
  for (const l of summary) emit(l);
  emit('--- end ---');
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const sleep = (ms) => new Promise((r) => globalThis.setTimeout(r, ms));
  process.exitCode = await main(process.argv.slice(2), process.env, { fetch: globalThis.fetch, sleep, out: (l) => console.log(l) });
}
