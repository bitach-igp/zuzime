// Checks docs/setup/store-review-notes.md (T-1265): the review notes for Apple and Google, one source file.
// Nothing here contacts Apple or Google. H fills the [[H: ...]] blanks and pastes each block into the consoles.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// VERIFY both limits against the current App Store Connect and Play Console help before the first submission.
const LIMITS = {
  appleNotes: 4000, // App Review "Notes"
  appleSignIn: 4000, // the sign-in explanation; the user name and password fields are left empty
  playAppAccess: 500, // Play "App access" instructions
};
const rel = (p) => fileURLToPath(new URL(p, import.meta.url));
const md = readFileSync(rel('../docs/setup/store-review-notes.md'), 'utf8');
const listing = JSON.parse(readFileSync(rel('../apps/mobile/store/listing.json'), 'utf8'));
const flags = new Map(JSON.parse(readFileSync(rel('../config/flags.json'), 'utf8')).map((f) => [f.key, f]));
const sim = readFileSync(rel('../packages/ports/src/auth.simulator.ts'), 'utf8');
const SIM_OTP_CODE = /SIM_OTP_CODE\s*=\s*'([^']+)'/.exec(sim)?.[1];
const len = (s) => [...s].length;

const BLOCKS = { appleNotes: 'asc-notes', appleSignIn: 'asc-signin', playAppAccess: 'play-app-access' };
const block = (id) => {
  const m = new RegExp(`<!-- block:${id}:start -->\\n\`\`\`text\\n([\\s\\S]*?)\\n\`\`\`\\n<!-- block:${id}:end -->`).exec(md);
  assert.ok(m, `block ${id} is missing or not fenced between its markers`);
  return m[1];
};
const blocks = Object.fromEntries(Object.entries(BLOCKS).map(([k, id]) => [k, block(id)]));
const BLANK = /\[\[H: ([^\]]+)\]\]/g;
const blanksIn = (t) => [...t.matchAll(BLANK)].map((m) => m[1]);
const section = (title) => {
  const m = new RegExp(`^## ${title}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm').exec(md);
  assert.ok(m, `section "${title}" is missing`);
  return m[1];
};

test('SIM_OTP_CODE was read from the simulator', () => {
  assert.match(SIM_OTP_CODE ?? '', /^\d{4,8}$/);
});

test('three blocks, each within its field limit', () => {
  assert.deepEqual(Object.keys(blocks), Object.keys(LIMITS));
  for (const [k, text] of Object.entries(blocks)) {
    assert.ok(len(text) > 0, `${k} is empty`);
    assert.ok(len(text) <= LIMITS[k], `${k} is ${len(text)} characters, limit ${LIMITS[k]}`);
  }
});

test('sign-in block says why there is no user name or password: a passkey account', () => {
  assert.match(blocks.appleSignIn, /user name/i);
  assert.match(blocks.appleSignIn, /password/i);
  assert.match(blocks.appleSignIn, /passkey/i);
});

test('every block gives the section 8 path: Create account, any phone number, the code, Create a passkey, screen lock, recording', () => {
  for (const k of Object.keys(blocks)) {
    const t = blocks[k];
    assert.match(t, /Create account/, k);
    assert.match(t, /any phone number/i, k);
    assert.match(t, /one-time code/i, k);
    assert.match(t, /Create a passkey/, k);
    assert.match(t, /screen lock/i, k);
    assert.match(t, /recording/i, k);
  }
});

test('blanks: every blank is [[H: ...]], and the file ends with exactly that list', () => {
  assert.equal((md.match(/\[\[/g) ?? []).length, [...md.matchAll(BLANK)].length, 'a [[ that is not [[H: what]]');
  assert.equal((md.match(/\]\]/g) ?? []).length, [...md.matchAll(BLANK)].length, 'a ]] that is not [[H: what]]');
  const used = new Set(blanksIn(md.slice(0, md.lastIndexOf('## Blanks a person fills'))));
  const tail = section('Blanks a person fills');
  assert.ok(md.trimEnd().endsWith(tail.trimEnd()), 'the blanks list is the last section');
  const listed = tail.split('\n').filter((l) => l.startsWith('- ')).map((l) => {
    const m = /^- \[\[H: ([^\]]+)\]\]/.exec(l);
    assert.ok(m, `list item is not a blank: ${l}`);
    return m[1];
  });
  assert.equal(new Set(listed).size, listed.length, 'no blank listed twice');
  assert.deepEqual([...used].sort(), [...listed].sort());
  const need = ['contact name', 'contact phone', 'contact e-mail', 'support address', 'staging one-time code', 'screen-recording link'];
  for (const n of need) assert.ok(listed.includes(n), `blank "${n}" is missing`);
  assert.ok(listed.includes('confirm on in staging'));
  assert.equal(listed.length, need.length + 1, 'only those blanks');
});

test('each "on" row carries a confirm blank', () => {
  const rows = blocks.appleNotes.split('\n').filter((l) => l.startsWith('- ') && l.includes('[[H: confirm on in staging]]'));
  assert.ok(rows.length >= 5, 'one confirm per on row');
});

test('no secret, number or code is in the file', () => {
  assert.ok(!md.includes(SIM_OTP_CODE), 'the simulator one-time code occurs');
  assert.ok(!/\b\d{6}\b/.test(md), 'a six-digit code');
  assert.ok(!/\+?\d[\d\s().-]{6,}\d/.test(md), 'a phone-number-shaped string');
  assert.ok(!md.includes('@'), 'an e-mail address or handle: use [[H: contact e-mail]]');
  assert.ok(!/\b[A-Za-z0-9_-]{32,}\b/.test(md), 'a token-shaped string');
  assert.ok(!/\b(?:AKIA|ASIA)[A-Z0-9]{12,}|\b(?:sk|pk|rk)_(?:live|test)_|\bgh[pousr]_[A-Za-z0-9]{10,}|\beyJ[A-Za-z0-9_-]{8,}|-----BEGIN/.test(md), 'a credential prefix');
  assert.ok(!/\b[A-Z][A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY)[A-Z0-9_]*\s*[=:]\s*\S+/.test(md), 'a secret name with a value');
  assert.ok(!/\bapi\.zuzime\.com/.test(md), 'the production API host');
  assert.ok(!/https?:\/\/\S*zuzime\.com\S*\/(?:sign|login|auth)/i.test(md), 'a sign-in target URL');
});

test('"off" names every money flag group that defaults off, and the flags really are off', () => {
  const groups = { wallet: 'wallet.', send: 'p2p.', card: 'card.' };
  for (const [g, prefix] of Object.entries(groups)) {
    const ks = [...flags.keys()].filter((k) => k.startsWith(prefix));
    assert.ok(ks.length > 0, `no flags for ${g}`);
    for (const k of ks) assert.equal(flags.get(k).defaultProd, false, `${k} is not default off`);
  }
  assert.deepEqual([...flags.keys()].filter((k) => /receipt/i.test(k)), [], 'a receipts flag now exists: add its row and its group');
  const off = section('What is off and why').toLowerCase();
  for (const w of ['wallet', 'send', 'card', 'receipts']) assert.ok(off.includes(w), `"off" does not name ${w}`);
  const t = blocks.appleNotes.toLowerCase();
  for (const w of ['wallet', 'sending', 'cards', 'donation receipts', 'invitations', 'request links', 'referral']) assert.ok(t.includes(w), `the notes do not name ${w} as off`);
});

test('claims vs flags: a claim row names its flag, and the state matches config/flags.json', () => {
  const body = section('Claims against flags');
  const rows = body.split('\n').filter((l) => l.startsWith('|')).slice(2);
  assert.ok(rows.length >= 10);
  for (const r of rows) {
    const [claim, flag, state] = r.split('|').slice(1, 4).map((c) => c.trim());
    assert.ok(['on', 'off'].includes(state), `state in: ${r}`);
    if (flag === '—') {
      assert.equal(state, 'on', `a claim with no flag can only be on: ${claim}`);
      continue;
    }
    for (const k of flag.split(',').map((s) => s.trim().replace(/`/g, ''))) {
      assert.ok(flags.has(k), `${k} is not in config/flags.json`);
      assert.equal(flags.get(k).defaultProd, state === 'on', `${k} is ${flags.get(k).defaultProd ? 'on' : 'off'} by default, row says ${state}`);
    }
  }
  for (const k of ['phase1.recipientInvite', 'phase1.requestLink', 'growth.referral', 'phase1.accountErasure', 'auth.passkey.primary', 'ui.hebrew']) assert.ok(body.includes(k), `${k} has no row`);
});

test('promises: nothing section 8 rules out', () => {
  const pasted = Object.values(blocks).join('\n');
  for (const re of [/coming soon/i, /\bsoon\b/i, /per-account/i, /review account/i, /demo account/i, /bypass/i, /override/i, /back door/i, /special access/i, /will (?:appear|arrive|be added)/i, /later update/i]) {
    assert.ok(!re.test(pasted), `a pasted block matches ${re}`);
  }
  assert.match(pasted, /same features/i, 'the notes say every account sees the same features');
});

test('consistent with listing.json: no invites, request links or referral claimed on', () => {
  for (const [name, re] of [['invitations', /invit/i], ['request links', /request link/i], ['referral', /referral/i]]) {
    const onRows = blocks.appleNotes.split('\n').filter((l) => l.startsWith('- ') && l.includes('[[H: confirm on in staging]]') && re.test(l));
    assert.deepEqual(onRows, [], `${name} is listed as on`);
    assert.ok(!re.test(listing.en.description), `listing.json mentions ${name}`);
  }
});

test('account deletion matches listing.json: Home, Settings, Close account, no erasure claim', () => {
  const sentence = listing.accountDeletion.en;
  assert.equal(sentence, 'You can close your account in the app (Home, Settings, Close account).');
  for (const k of ['appleNotes', 'playAppAccess']) assert.ok(blocks[k].includes('Home, Settings, Close account'), `${k} does not give the path`);
  assert.ok(blocks.appleNotes.includes(sentence), 'the notes use listing.json accountDeletion.en');
  assert.equal(flags.get('phase1.accountErasure').defaultProd, false);
  const pasted = Object.values(blocks).join('\n');
  assert.ok(!/eras|wipe|purge|permanent|data (?:is|are|will be) (?:deleted|removed)|delete your data|Home, Close account/i.test(pasted), 'an erasure claim or the old path');
});

test('the product paragraph is listing.json promotionalText, so the two cannot drift', () => {
  assert.ok(blocks.appleNotes.includes(listing.en.promotionalText));
});

test('English only, and the build is the review profile on staging with sample data', () => {
  assert.ok(!/[֐-׿]/.test(md), 'Hebrew in the review notes');
  for (const k of ['appleNotes', 'playAppAccess']) {
    assert.match(blocks[k], /test environment|staging/i, k);
    assert.match(blocks[k], /sample data/i, k);
    assert.match(blocks[k], /no real money/i, k);
  }
  assert.match(blocks.appleNotes, /review/i);
});
