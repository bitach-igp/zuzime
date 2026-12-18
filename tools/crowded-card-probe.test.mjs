// T-1683: tests for tools/crowded-card-probe.mjs. No network: `main` runs over a stub `fetch` and a no-op `sleep`.
// The card answers use the key names of FakeCrowded's `cardJson` (packages/adapters/src/crowded/fake-crowded.ts, a
// TypeScript file this test does not import), plus the 2026-12-06 `limits` keys and a planted `walletToken` key.
// Every value below is made up. Run: `node --test tools/crowded-card-probe.test.mjs`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { allowed, collectSeen, keyPaths, main, probeKey, redact, safeId, SANDBOX_BASE_URL } from './crowded-card-probe.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TOKEN = 'eyJtesttoken.payload.signature';
const CH = 'c0ffee00-1111-4222-8333-444455556666';
const CARD = 'card-aaaa-bbbb-cccc-dddd-000000000001';
const ACCOUNT = 'acct-aaaa-bbbb-cccc-dddd-000000000001';
const CONTACT = 'cont-aaaa-bbbb-cccc-dddd-000000000001';
const SECRETS = [TOKEN, CH, CARD, ACCOUNT, CONTACT, '4242', '2029-08', '123456789', '084106768'];
const POST_PATHS = [/^chapters\/[^/]+\/contacts$/, /^chapters\/[^/]+\/accounts$/, /^chapters\/[^/]+\/cards\/[^/]+\/(freeze|unfreeze|report-lost)$/];

const json = (status, body) => new globalThis.Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const errBody = (status, type, message, code) => json(status, { type, statusCode: status, message, ...(code ? { code } : {}) });

/** A small in-memory chapter. `opts`: bankDown, notApproved, failReadAfterFreeze, replaceAfterLists (n), noReplace. */
function stub(opts = {}) {
  const st = { contacts: [], accounts: [], cards: [], keys: new Map(), calls: [], frozeOnce: false, lists: 0, lost: false };
  const cardJson = (c) => ({ cardId: opts.badCardId ?? c.id, contactId: CONTACT, contactName: 'Card Holder Example', last4Digits: '4242', accountId: ACCOUNT, depositProduct: 'perdiem', expirationDate: '2029-08', balance: 0, available: 0, status: c.status, type: c.type, pinStatus: null, limits: { dailyWithdrawal: 100000, dailyPurchase: 500000 }, walletToken: 'tok-1' });
  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    assert.ok(url.startsWith(`${SANDBOX_BASE_URL}/`), `request outside the sandbox base: ${url}`);
    const [path, qs = ''] = url.slice(SANDBOX_BASE_URL.length + 1).split('?');
    const q = Object.fromEntries(new globalThis.URLSearchParams(qs));
    const body = init.body ? JSON.parse(init.body) : undefined;
    st.calls.push({ method, path, q, body, auth: init.headers?.Authorization, redirect: init.redirect });
    if (opts.redirectPost && method === 'POST') return new globalThis.Response('', { status: 307, headers: { location: 'https://elsewhere.example.com/x' } });
    if (init.headers?.Authorization !== `Bearer ${TOKEN}`) return errBody(401, 'AuthError', 'no');
    const rest = path.replace(`chapters/${CH}`, '@');
    if (method === 'GET' && rest === '@') return json(200, { data: { id: CH, name: 'Probe Chapter', status: 'Approved', type: 'Chapter' } });
    if (method === 'GET' && rest === '@/accounts') {
      if (opts.bankDown) return errBody(500, 'UnitError', 'Unit says: Bearer token is invalid or expired');
      if (opts.notApproved) return errBody(403, 'ForbiddenError', 'not approved', 'NOT_APPROVED');
      return json(200, { data: { data: st.accounts.map((a) => ({ ...a, limits: { achDailyDebit: 1000000 } })), meta: { pagination: { total: st.accounts.length } } } });
    }
    if (method === 'GET' && rest === '@/contacts') return json(200, { data: st.contacts.filter((c) => !q.search || c.email === q.search), meta: { pagination: { total: st.contacts.length } } });
    if (method === 'POST' && rest === '@/contacts') {
      const c = { id: CONTACT, ...body.data[0] };
      st.contacts.push(c);
      return json(201, { data: [c] });
    }
    if (method === 'POST' && rest === '@/accounts') {
      if (opts.bankDown) return errBody(500, 'UnitError', 'Unit says: Bearer token is invalid or expired');
      const key = body.data.idempotencyKey;
      st.keys.set(key, (st.keys.get(key) ?? 0) + 1);
      const replay = st.accounts.length > 0;
      if (!replay) {
        st.accounts.push({ id: ACCOUNT, contactId: body.data.items[0].contactId, product: 'perdiem', status: 'Open' });
        st.cards.push({ id: CARD, status: 'Active', type: 'digital' });
      }
      return json(200, { data: { results: [{ accountId: ACCOUNT, contactId: CONTACT, accountCreated: !replay, cardCreated: !replay, cardId: CARD }] } });
    }
    if (method === 'GET' && rest === '@/cards') {
      st.lists++;
      if (st.lost) st.lostReads = (st.lostReads ?? 0) + 1;
      if (st.lost && opts.replaceAfterLists !== undefined && st.lostReads >= opts.replaceAfterLists && st.cards.length === 1) st.cards.push({ id: 'card-replacement-0000000000000002', status: 'Active', type: 'digital' });
      return json(200, { data: st.cards.map(cardJson), meta: { pagination: { total: st.cards.length } } });
    }
    let m;
    if ((m = rest.match(/^@\/cards\/([^/]+)$/)) && method === 'GET') {
      const c = st.cards.find((x) => x.id === m[1]);
      if (opts.failReadAfterFreeze && st.frozeOnce && c?.status === 'Frozen') return errBody(500, 'Error', 'boom');
      return c ? json(200, { data: cardJson(c) }) : errBody(404, 'NotExistError', 'no');
    }
    if ((m = rest.match(/^@\/cards\/([^/]+)\/(freeze|unfreeze|report-lost)$/)) && method === 'POST') {
      const c = st.cards.find((x) => x.id === m[1]);
      if (!c) return errBody(404, 'NotExistError', 'no');
      if (m[2] === 'freeze') { c.status = 'Frozen'; st.frozeOnce = true; if (opts.freeze5xx) return errBody(500, 'Error', 'boom'); }
      if (m[2] === 'unfreeze') c.status = 'Active';
      if (m[2] === 'report-lost') { c.status = 'Lost'; st.lost = true; }
      return json(200, { data: cardJson(c) });
    }
    if (method === 'GET' && /^@\/cards\/[^/]+\/(wallet|provisioning)$/.test(rest)) return /wallet$/.test(rest) ? json(200, { data: { provider: 'x', tokenRef: 'y' } }) : errBody(404, 'NotExistError', 'no');
    return errBody(404, 'NotExistError', 'no route');
  };
  return { st, fetch };
}

const baseEnv = (extra = {}) => ({ CROWDED_CARD_PROBE: '1', CROWDED_SANDBOX_TOKEN: TOKEN, CROWDED_SANDBOX_CHAPTER_ID: CH, ...extra });
async function run(argv, env, s = stub()) {
  const lines = [];
  const sleeps = [];
  const code = await main(argv, env, { fetch: s.fetch, sleep: async (ms) => void sleeps.push(ms), out: (l) => lines.push(l) });
  return { code, lines, text: lines.join('\n'), sleeps, ...s };
}
const noSecrets = (text) => { for (const v of SECRETS) assert.ok(!text.includes(v), `output holds ${v}`); assert.ok(!/\d{4,}/.test(text), 'output holds a 4-digit run'); };

// (a)
test('(a) without the gate nothing is sent and the skip line prints', async () => {
  const r = await run([], { CROWDED_SANDBOX_TOKEN: TOKEN, CROWDED_SANDBOX_CHAPTER_ID: CH });
  assert.equal(r.code, 0);
  assert.equal(r.st.calls.length, 0);
  assert.equal(r.text, 'crowded card probe: skipped (CROWDED_CARD_PROBE is not 1); nothing sent');
  const r2 = await run([], baseEnv({ CROWDED_CARD_PROBE: '0' }));
  assert.equal(r2.st.calls.length, 0);
});

test('(a) --check sends nothing and prints set or missing, never a value', async () => {
  for (const env of [baseEnv(), { CROWDED_SANDBOX_TOKEN: TOKEN }, {}]) {
    const r = await run(['--check'], env);
    assert.equal(r.st.calls.length, 0);
    assert.match(r.text, new RegExp(`CROWDED_SANDBOX_TOKEN: ${env.CROWDED_SANDBOX_TOKEN ? 'set' : 'missing'}`));
    assert.match(r.text, new RegExp(`CROWDED_SANDBOX_CHAPTER_ID: ${env.CROWDED_SANDBOX_CHAPTER_ID ? 'set' : 'missing'}`));
    assert.match(r.text, /gate: (on|off)/);
    assert.match(r.text, /sandbox ok/);
    assert.ok(!r.text.includes(TOKEN) && !r.text.includes(CH));
  }
  assert.match((await run(['--check'], baseEnv())).text, /gate: on/);
  assert.match((await run(['--check'], { ...baseEnv(), CROWDED_CARD_PROBE: '' })).text, /gate: off/);
});

// (b)
test('(b) a base URL that is not the sandbox exits 2 with no request', async () => {
  for (const url of ['http://sandbox-api.crowdedfinance.com/api/v1', 'https://example.com/api/v1', 'https://api.crowdedfinance.com/api/v1', 'https://sandbox-api.crowdedfinance.com/other/v1', 'https://sandbox-api.crowdedfinance.com/api/v1//']) {
    const r = await run([], baseEnv({ CROWDED_BASE_URL: url }));
    assert.equal(r.code, 2, url);
    assert.equal(r.st.calls.length, 0, url);
    assert.match(r.text, /refused: CROWDED_BASE_URL is not the Crowded sandbox; nothing sent/);
  }
});

test('(b) unset and the exact sandbox URL, with or without one trailing slash, are accepted; the constant equals client.ts', async () => {
  for (const url of [undefined, SANDBOX_BASE_URL, `${SANDBOX_BASE_URL}/`]) {
    const r = await run([], baseEnv(url === undefined ? {} : { CROWDED_BASE_URL: url }));
    assert.equal(r.code, 0, String(url));
    assert.ok(r.st.calls.length > 0);
  }
  const client = readFileSync(`${ROOT}packages/adapters/src/crowded/client.ts`, 'utf8');
  assert.equal(client.match(/export const SANDBOX_BASE_URL = '([^']+)'/)?.[1], SANDBOX_BASE_URL);
});

// (c)
test('(c) redact replaces the token, the chapter id, every seen id and card-data value, and any 4-digit run', () => {
  const seen = new Set([TOKEN, CH, CARD, '2029-08', '123456789']);
  const line = `x ${TOKEN} ${CH} ${CARD} 2029-08 123456789 pin 4242 ok 123 end`;
  const out = redact(line, seen);
  for (const v of [TOKEN, CH, CARD, '2029-08', '123456789', '4242']) assert.ok(!out.includes(v), v);
  assert.ok(out.includes('<redacted>') && out.includes('123 end'));
  assert.equal(redact('a 12345 b 999 c', new Set()), 'a <redacted> b 999 c');
});

test('(c) a whole run prints none of the stub ids, last four digits, expiry or token', async () => {
  for (const argv of [[], ['--lost']]) {
    const s = stub({ replaceAfterLists: 2 });
    await run([], baseEnv(), s);
    const r = await run(argv, baseEnv(), s);
    noSecrets(r.text);
  }
  noSecrets((await run([], baseEnv(), stub({ bankDown: true }))).text);
});

// (d)
test('(d) keyPaths gives sorted names to depth 3, [] for arrays, names only', () => {
  assert.deepEqual(keyPaths({ b: 1, a: { x: { y: { z: 1 } } }, items: [{ accountId: 'v1' }] }), ['a', 'a.x', 'a.x.y', 'b', 'items', 'items[].accountId']);
  assert.deepEqual(keyPaths('str'), []);
});

test('(d) the planted wallet key is listed, and a status value with a digit prints <value>', async () => {
  const r = await run([], baseEnv());
  assert.match(r.text, /wallet-like keys: .*walletToken/);
  const s = stub();
  const orig = s.fetch;
  s.fetch = async (url, init) => {
    const res = await orig(url, init);
    if (/\/cards\/[^/?]+$/.test(url) && (init?.method ?? 'GET') === 'GET') {
      const b = await res.json();
      b.data.status = 'Active2';
      return json(200, b);
    }
    return res;
  };
  const r2 = await run([], baseEnv(), s);
  assert.match(r2.text, /status=<value>/);
  assert.ok(!r2.text.includes('Active2'));
});

// (e)
test('(e) a full run creates once, a second run finds and replays the key, and the card is frozen then unfrozen', async () => {
  const s = stub();
  const r1 = await run([], baseEnv(), s);
  assert.equal(r1.code, 0, r1.text);
  const posts = (p) => s.st.calls.filter((c) => c.method === 'POST' && p.test(c.path));
  assert.equal(posts(/contacts$/).length, 1);
  assert.equal(posts(/accounts$/).length, 1);
  assert.match(r1.text, /contact: created/);
  assert.match(r1.text, /status=Frozen/);
  assert.ok(r1.text.indexOf('status=Frozen') < r1.text.lastIndexOf('status=Active'));
  assert.equal(s.st.cards[0].status, 'Active');
  const order = s.st.calls.filter((c) => /cards\/[^/]+(\/(freeze|unfreeze))?$/.test(c.path)).map((c) => `${c.method} ${c.path.split('/').pop() === CARD ? 'card' : c.path.split('/').pop()}`);
  assert.deepEqual(order, ['GET card', 'POST freeze', 'GET card', 'POST unfreeze', 'GET card']);
  const key1 = posts(/accounts$/)[0].body.data.idempotencyKey;
  assert.match(key1, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(key1, probeKey('zuzcardprobe'));
  assert.notEqual(probeKey('other'), key1);
  const r2 = await run([], baseEnv(), s);
  assert.match(r2.text, /contact: found/);
  assert.equal(posts(/contacts$/).length, 1);
  assert.equal(posts(/accounts$/)[1].body.data.idempotencyKey, key1);
  assert.equal(s.st.keys.get(key1), 2);
  assert.match(r2.text, /accountCreated=false/);
});

test('(e) a failed read after a freeze leads to one unfreeze and says the card was unfrozen; a failed unfreeze says left Frozen', async () => {
  const s = stub({ failReadAfterFreeze: true });
  const r = await run([], baseEnv(), s);
  assert.equal(r.code, 1);
  assert.equal(s.st.calls.filter((c) => /unfreeze$/.test(c.path)).length, 1);
  assert.match(r.text, /recovery: .*card unfrozen/);
  assert.ok(!/left Frozen/.test(r.text));
  const s2 = stub();
  const orig = s2.fetch;
  let unfreezes = 0;
  s2.fetch = async (url, init) => (/unfreeze$/.test(url) ? (unfreezes++, errBody(500, 'Error', 'x')) : orig(url, init));
  const r2 = await run([], baseEnv(), s2);
  assert.equal(r2.code, 1);
  assert.match(r2.text, /card left Frozen/);
  assert.equal(unfreezes, 1);
});

test('(e) a card found Frozen is unfrozen and says started frozen', async () => {
  const s = stub();
  await run([], baseEnv(), s);
  s.st.cards[0].status = 'Frozen';
  const r = await run([], baseEnv(), s);
  assert.match(r.text, /started frozen/);
  assert.equal(s.st.cards[0].status, 'Active');
  assert.equal(r.code, 0);
});

test('(e) a UnitError 500 on accounts gives the bank link diagnosis and later steps skipped (no card)', async () => {
  const r = await run([], baseEnv(), stub({ bankDown: true }));
  assert.equal(r.code, 1);
  assert.match(r.text, /diagnosis: bank link not usable \(UnitError wrapping 401\)/);
  assert.match(r.text, /step 3 [^\n]*: skipped \(no card\)/);
  assert.match(r.text, /step 4 [^\n]*: skipped \(no card\)/);
  assert.ok(!/Bearer/.test(r.text), 'the vendor message is never printed');
  assert.match(r.text, /--- card probe summary ---[\s\S]*bank link not usable[\s\S]*--- end ---/);
});

test('(e) NOT_APPROVED is named', async () => {
  const r = await run([], baseEnv(), stub({ notApproved: true }));
  assert.match(r.text, /diagnosis: NOT_APPROVED/);
  assert.equal(r.code, 1);
});

// (f)
test('(f) --lost sends no contact or account POST, one report-lost, and sees the replacement', async () => {
  const s = stub({ replaceAfterLists: 2 });
  await run([], baseEnv(), s);
  const before = s.st.calls.length;
  const r = await run(['--lost'], baseEnv(), s);
  const mine = s.st.calls.slice(before);
  assert.equal(mine.filter((c) => c.method === 'POST' && /(contacts|accounts)$/.test(c.path)).length, 0);
  assert.equal(mine.filter((c) => /report-lost$/.test(c.path)).length, 1);
  assert.equal(mine.filter((c) => /freeze$/.test(c.path)).length, 0);
  assert.match(r.text, /replacement=no/);
  assert.match(r.text, /replacement=yes/);
  assert.match(r.text, /Lost\/digital=1/);
  assert.ok(r.sleeps.includes(5000));
});

test('(f) --lost without a replacement polls 6 times and says no; without --lost no report-lost is sent', async () => {
  const s = stub();
  await run([], baseEnv(), s);
  assert.equal(s.st.calls.filter((c) => /report-lost$/.test(c.path)).length, 0);
  const before = s.st.lists;
  const r = await run(['--lost'], baseEnv(), s);
  assert.equal(s.st.lists - before, 1 + 1 + 6, 'preflight, find, then six reads');
  assert.ok(!/replacement=yes/.test(r.text));
  assert.match(r.text, /step 5 [^\n]*: pass/);
  assert.match((await run([], baseEnv(), stub())).text, /step 5 [^\n]*: skipped \(no --lost\)/);
});

// (g)
test('(g) every request is a GET or one of the POST paths, and none is a DELETE', async () => {
  const s = stub({ replaceAfterLists: 3 });
  await run([], baseEnv(), s);
  await run([], baseEnv(), s);
  await run(['--lost'], baseEnv(), s);
  await run([], baseEnv(), stub({ failReadAfterFreeze: true }));
  assert.ok(s.st.calls.length > 20);
  for (const c of s.st.calls) {
    assert.ok(c.method === 'GET' || c.method === 'POST', c.method);
    if (c.method === 'POST') assert.ok(POST_PATHS.some((p) => p.test(c.path)), c.path);
    assert.ok(!/close|report-stolen|payments|PATCH/.test(c.path), c.path);
    assert.equal(c.auth, `Bearer ${TOKEN}`);
  }
});

test('(g) report-lost is never sent without --lost, and sleeps 1 s between calls', async () => {
  const r = await run([], baseEnv());
  assert.ok(!r.st.calls.some((c) => /report-lost/.test(c.path)));
  assert.equal(r.sleeps.filter((ms) => ms === 1000).length, r.st.calls.length - 1);
});

test('(g) the allowlist refuses every other method and path', () => {
  const c = 'chapters/x';
  for (const m of ['DELETE', 'PATCH', 'PUT']) assert.equal(allowed(m, `${c}/cards/y`, true), false, m);
  for (const p of ['cards/y/close', 'cards/y/report-stolen', 'payments', 'accounts/y/close', 'cards/y/replace']) assert.equal(allowed('POST', `${c}/${p}`, true), false, p);
  for (const p of ['contacts', 'accounts', 'cards/y/freeze', 'cards/y/unfreeze']) assert.equal(allowed('POST', `${c}/${p}`), true, p);
  assert.equal(allowed('POST', `${c}/cards/y/report-lost`), false);
  assert.equal(allowed('POST', `${c}/cards/y/report-lost`, true), true);
  assert.equal(allowed('GET', `${c}/cards/y/wallet`), true);
});

test('(c) collectSeen keeps id-like and card-data values and nothing else', () => {
  const seen = new Set();
  collectSeen({ cardId: 'idval-1', items: [{ accountId: 'idval-2', last4Digits: '4242' }], n: { accountNumber: 'acctnum-9', expirationDate: '2029-08', status: 'Active', name: 'Bob' } }, seen);
  assert.deepEqual([...seen].sort(), ['2029-08', '4242', 'acctnum-9', 'idval-1', 'idval-2']);
});

// review round 1
test('(g) redirects are never followed: redirect is manual and a 307 on a POST fails the step with no further request', async () => {
  const s = stub({ redirectPost: true });
  const r = await run([], baseEnv(), s);
  assert.equal(r.code, 1);
  assert.ok(s.st.calls.every((c) => c.redirect === 'manual'));
  assert.equal(s.st.calls.filter((c) => c.method === 'POST').length, 1, 'one POST, no retry, no second request');
  assert.match(r.text, /contact create HTTP 307/);
  assert.match(r.text, /step 2 [^\n]*: fail/);
  assert.match(r.text, /step 3 [^\n]*: skipped \(no card\)/);
  assert.ok(!r.text.includes('elsewhere'));
});

test('(g) an id from a vendor answer that is not a plain word never reaches a path', async () => {
  for (const bad of ['..', 'a/b', '../x']) {
    const s = stub({ badCardId: bad });
    const r = await run([], baseEnv(), s);
    assert.equal(r.code, 1, bad);
    assert.ok(s.st.calls.every((c) => !c.path.includes('..') && !/cards\/[^/]*\//.test(c.path.replace(/\/(freeze|unfreeze|report-lost)$/, ''))), bad);
    assert.ok(!s.st.calls.some((c) => c.method === 'POST' && /cards/.test(c.path)), bad);
    assert.match(r.text, /card id in the answer is not a plain id/);
    assert.match(r.text, /step 3 [^\n]*: skipped \(no card\)/);
  }
  assert.equal(safeId('..'), false);
  assert.equal(safeId('a/b'), false);
  assert.equal(safeId(12345), true);
  assert.equal(safeId(CARD), true);
});

test('a freeze that answers 5xx says the card may be Frozen and tries one unfreeze', async () => {
  const s = stub({ freeze5xx: true });
  const r = await run([], baseEnv(), s);
  assert.equal(r.code, 1);
  assert.match(r.text, /the card may be Frozen/);
  assert.equal(s.st.calls.filter((c) => /\/unfreeze$/.test(c.path)).length, 1);
  assert.match(r.text, /recovery: card unfrozen/);
  assert.equal(s.st.cards[0].status, 'Active');
});

test('(f) --lost refuses with no write when the account already has a Lost card or a replacement', async () => {
  const s = stub({ replaceAfterLists: 1 });
  await run([], baseEnv(), s);
  await run(['--lost'], baseEnv(), s);
  const reports = () => s.st.calls.filter((c) => /report-lost$/.test(c.path)).length;
  assert.equal(reports(), 1);
  const r = await run(['--lost'], baseEnv(), s);
  assert.equal(reports(), 1, 'a second run must not report the replacement lost');
  assert.match(r.text, /already has a Lost card or a replacement; nothing sent/);
  assert.match(r.text, /step 5 [^\n]*: skipped \(already reported lost\)/);
  assert.equal(s.st.cards.find((c) => c.id !== CARD).status, 'Active');
});

test('(d) a key name that is not a plain word prints as <key>', () => {
  assert.deepEqual(keyPaths({ 'a-b': 1, abc_1: { '../x': 1, 'id 5': 2 }, ok: 1, [`k${'x'.repeat(41)}`]: 1 }), ['<key>', 'abc_1', 'abc_1.<key>', 'ok']);
});

test('--name is case-insensitive: Zuz and zuz share one key and one account', async () => {
  assert.equal(probeKey('Zuz'), probeKey('zuz'));
  const s = stub();
  await run(['--name', 'Zuz'], baseEnv(), s);
  await run(['--name', 'zuz'], baseEnv(), s);
  const keys = s.st.calls.filter((c) => /accounts$/.test(c.path) && c.method === 'POST').map((c) => c.body.data.idempotencyKey);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(s.st.contacts.length, 1);
});

test('(f) --lost refuses with no write when the account holds more than one card', async () => {
  const s = stub();
  await run([], baseEnv(), s);
  s.st.cards.push({ id: 'card-second-0000000000000002', status: 'Active', type: 'digital' });
  const r = await run(['--lost'], baseEnv(), s);
  assert.equal(s.st.calls.filter((c) => /report-lost$/.test(c.path)).length, 0);
  assert.match(r.text, /nothing sent/);
});
