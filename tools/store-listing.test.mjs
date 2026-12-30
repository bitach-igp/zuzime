// Checks apps/mobile/store/listing.json (T-1262) against the store limits and the copy rules.
// Nothing here contacts Apple or Google. H pastes the text into both consoles and owns any change.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The one table of limits. VERIFY each number against the current App Store Connect and Play Console
// help before the first submission; a change in a store's limit is a change to this table only.
const LIMITS = {
  name: 30, // Apple app name
  playTitle: 30,
  subtitle: 30,
  promotionalText: 170,
  description: 4000,
  keywordsBytes: 100, // UTF-8 bytes, comma separated, no spaces after commas
  shortDescription: 80, // Play
  fullDescription: 4000, // Play
};
const LOCALE_KEYS = ['name', 'subtitle', 'promotionalText', 'description', 'keywords', 'shortDescription', 'fullDescription'];
const SHARED_KEYS = ['supportUrl', 'privacyUrl', 'marketingUrl', 'category', 'accountDeletion', 'contact'];
const URL_RE = /^https:\/\/zuzime\.com(\/[a-z0-9][a-z0-9\-/]*)?$/;

const listing = JSON.parse(readFileSync(fileURLToPath(new URL('../apps/mobile/store/listing.json', import.meta.url)), 'utf8'));
const LOCALES = ['en', 'he'];
const len = (s) => [...s].length;
// Everything a store shows. `_note` is for the owner and ships nowhere.
const shipped = (loc) => Object.entries(listing[loc]).filter(([k]) => k !== '_note').map(([k, v]) => [`${loc}.${k}`, v]);
const allShipped = [
  ...LOCALES.flatMap(shipped),
  ['accountDeletion.en', listing.accountDeletion?.en ?? ''],
  ['accountDeletion.he', listing.accountDeletion?.he ?? ''],
];

// Phrases a reviewer could read as an off feature or a promise (rollout plan 3.9). `card` stays banned until the card gate passes.
// The one sentence allowed to name money: it says money features are not in this release.
const DISCLAIMERS = [/Features that move money are not in this release\./g, /יכולות שמעבירות כסף אינן כלולות בגרסה הזו\./g];
const MONEY = [[/\bmoney\b/i, 'money'], [/כסף/, 'כסף']];
export const violations = (text) => {
  const bare = DISCLAIMERS.reduce((t, re) => t.replace(re, ''), text);
  return [...BANNED.filter(([re]) => re.test(text)), ...MONEY.filter(([re]) => re.test(bare))].map(([, label]) => label);
};
const BANNED = [
  [/coming soon/i, 'coming soon'], [/\bsoon\b/i, 'soon'], [/בקרוב/, 'בקרוב'],
  [/will arrive/i, 'will arrive'], [/later update/i, 'later update'], [/יגיעו/, 'יגיעו'], [/בעדכון מאוחר/, 'בעדכון מאוחר'],
  [/e-?sim/i, 'eSIM'], [/insurance/i, 'insurance'], [/ביטוח/, 'ביטוח'],
  [/concierge/i, 'concierge'], [/קונסיירז/, 'קונסיירז'],
  [/\bcards?\b/i, 'card'], [/כרטיס/, 'כרטיס'],
  [/\bAI\b/, 'AI'], [/assistant/i, 'assistant'], [/(?<![א-ת])[הולבכמש]?עוזר(?:ת|ים|ות)?(?![א-ת])/, 'עוזר'], [/בינה מלאכותית/, 'AI (he)'],
  [/\d/, 'a digit (a number could read as a rate, fee or limit)'], [/[%$€₪£]/, 'a currency or percent sign'],
  [/\bwallets?\b/i, 'wallet'], [/ארנק/, 'ארנק'],
  [/\binvit/i, 'invite'], [/הזמי?נ/, 'הזמנ'],
  [/request links?/i, 'request link'], [/\breferrals?\b/i, 'referral'], [/הפני|הפנו/, 'הפני'],
  [/\bpay(?:s|ing|ment|ments)?\b/i, 'pay or payment'], [/תשלום|תשלומ/, 'תשלום'],
  [/\btransfer/i, 'transfer'], [/העבר/, 'העבר'],
  [/\bTODO\b/, 'TODO'], [/\bTBD\b/, 'TBD'], [/\[|\]/, 'a bracket'], [/lorem/i, 'Lorem'],
];

test('shape: en and he carry the same keys, plus the shared keys', () => {
  for (const loc of LOCALES) {
    for (const k of LOCALE_KEYS) assert.equal(typeof listing[loc]?.[k], 'string', `${loc}.${k} must be a string`);
  }
  assert.deepEqual(Object.keys(listing.en).sort(), Object.keys(listing.he).sort());
  for (const k of SHARED_KEYS) assert.ok(listing[k] !== undefined, `${k} is missing`);
  assert.deepEqual(Object.keys(listing).filter((k) => !LOCALES.includes(k) && k !== '_note').sort(), [...SHARED_KEYS].sort());
  assert.equal(listing.category, 'Finance');
  for (const loc of LOCALES) assert.ok(listing[loc]._note.length > 0, `${loc}._note is required`);
  assert.match(listing.he._note, /unreviewed/i, 'the Hebrew note says it is unreviewed');
});

test('the name is Zuz in both locales', () => {
  for (const loc of LOCALES) assert.equal(listing[loc].name, 'Zuz');
});

test('limits: every field fits its store limit', () => {
  for (const loc of LOCALES) {
    const l = listing[loc];
    assert.ok(len(l.name) > 0 && len(l.name) <= LIMITS.name, `${loc}.name`);
    assert.ok(len(l.name) <= LIMITS.playTitle, `${loc} Play title`);
    assert.ok(len(l.subtitle) > 0 && len(l.subtitle) <= LIMITS.subtitle, `${loc}.subtitle is ${len(l.subtitle)}`);
    assert.ok(len(l.promotionalText) > 0 && len(l.promotionalText) <= LIMITS.promotionalText, `${loc}.promotionalText is ${len(l.promotionalText)}`);
    assert.ok(len(l.description) > 0 && len(l.description) <= LIMITS.description, `${loc}.description is ${len(l.description)}`);
    assert.ok(len(l.shortDescription) > 0 && len(l.shortDescription) <= LIMITS.shortDescription, `${loc}.shortDescription is ${len(l.shortDescription)}`);
    assert.ok(len(l.fullDescription) > 0 && len(l.fullDescription) <= LIMITS.fullDescription, `${loc}.fullDescription is ${len(l.fullDescription)}`);
    const bytes = Buffer.byteLength(l.keywords, 'utf8');
    assert.ok(bytes > 0 && bytes <= LIMITS.keywordsBytes, `${loc}.keywords is ${bytes} bytes`);
  }
});

test('keywords: comma separated, no spaces after commas, none empty or repeated, none from the name', () => {
  for (const loc of LOCALES) {
    const k = listing[loc].keywords;
    assert.ok(!/,\s|\s,/.test(k), `${loc}: no space around a comma`);
    assert.equal(k, k.trim());
    const parts = k.split(',');
    assert.ok(parts.every((p) => p.length > 0), `${loc}: no empty keyword`);
    assert.equal(new Set(parts.map((p) => p.toLowerCase())).size, parts.length, `${loc}: no keyword twice`);
    const nameWords = listing[loc].name.toLowerCase().split(/\s+/);
    for (const w of k.toLowerCase().split(/[,\s]+/)) assert.ok(!nameWords.includes(w), `${loc}: "${w}" repeats the name`);
  }
});

test('URLs: https://zuzime.com only, no query, no fragment', () => {
  for (const k of ['supportUrl', 'privacyUrl', 'marketingUrl']) assert.match(listing[k], URL_RE, k);
  assert.match(listing.accountDeletion.webUrl, URL_RE, 'accountDeletion.webUrl');
  for (const u of [listing.supportUrl, listing.privacyUrl, listing.marketingUrl, listing.accountDeletion.webUrl]) {
    const p = new URL(u);
    assert.equal(p.host, 'zuzime.com');
    assert.equal(p.search + p.hash + p.username + p.port, '');
  }
});

test('copy rules: no off feature, promise, number or placeholder in anything a store shows', () => {
  for (const [where, text] of allShipped) {
    assert.ok(text.length > 0, `${where} is empty`);
    assert.deepEqual(violations(text), [], `${where} contains a banned phrase`);
  }
});

test('the copy says plainly that money features are not in this release', () => {
  for (const k of ['promotionalText', 'description', 'fullDescription']) {
    assert.match(listing.en[k], /not in this release/i, `en.${k}`);
    assert.match(listing.he[k], /אינן כלולות בגרסה הזו/, `he.${k}`);
  }
});

test('the copy says what this release does, in the present tense, in both languages', () => {
  for (const k of ['description', 'fullDescription']) {
    assert.match(listing.en[k], /This release is for your account: signing in, your profile, help and settings\./, `en.${k}`);
    assert.match(listing.he[k], /הגרסה הזו מיועדת לחשבון שלכם: כניסה, פרופיל, עזרה והגדרות\./, `he.${k}`);
  }
});

test('the deletion sentence names the in-app path T-1260 builds, and both descriptions carry it', () => {
  assert.match(listing.accountDeletion.en, /Home, Settings, Close account/);
  assert.match(listing.accountDeletion.he, /בית, הגדרות, סגירת החשבון/);
  for (const k of ['description', 'fullDescription']) {
    assert.ok(listing.en[k].includes(listing.accountDeletion.en), `en.${k} carries the sentence`);
    assert.ok(listing.he[k].includes(listing.accountDeletion.he), `he.${k} carries the sentence`);
  }
});

test('the ban list catches pasted copy and lets the disclaimer through', () => {
  for (const bad of ['Invite friends', 'Open your wallet', 'Share your referral code', 'Create a request link', 'Make a payment', 'Pay a friend', 'Transfer funds', 'Send money', 'הזמינו חברים', 'ארנק דיגיטלי', 'קוד הפניה', 'תשלום מהיר', 'העברה בנקאית', 'שלחו כסף', 'העוזר שלכם', 'They will arrive in a later update.', 'It will Arrive next month', 'Coming in a Later Update', 'הן יגיעו בעדכון מאוחר יותר.'])
    assert.notDeepEqual(violations(bad), [], `"${bad}" must fail`);
  for (const good of ['Features that move money are not in this release.', 'יכולות שמעבירות כסף אינן כלולות בגרסה הזו.'])
    assert.deepEqual(violations(good), [], `"${good}" must pass`);
});

test('contact: the company e-mail, website and phone the store consoles ask for (T-2275)', () => {
  assert.deepEqual(listing.contact, { email: 'support@zuzime.com', website: 'https://zuzime.com', phone: '+1 786-871-6711' });
});
