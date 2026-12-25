// TST-NOT-001 (T-1850, REQ-NOT-001): tools/notify-copy.mjs prints the template map of one binding from config/notify-copy.json.
// Node only: `node --test tools/notify-copy.test.mjs`. It reads files and starts the tool; no service is called.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadApiConfig, loadWorkerConfig, STAFF_MAIL_TEMPLATES } from '../apps/api/src/config.ts';
import { loadNoticeCopy, REVIEW_MARK } from '../apps/api/src/notify/copy.ts';
import { DOC, run, staffMailCopy } from './notify-copy.mjs';

const TOOL = fileURLToPath(new URL('./notify-copy.mjs', import.meta.url));
// No environment but the path: the tool needs none.
const tool = (...args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });

const copy = loadNoticeCopy();
const doc = readFileSync(DOC, 'utf8');
const names = (channel) => Object.keys(copy.templates).filter((name) => copy.templates[name][channel]);

const env = {
  APP_ENV: 'preview',
  DATABASE_URL: 'postgres://club_app@db.example:5432/club',
  PROVIDER_MODE_DEFAULT: 'sim',
  JWT_SIGNING_KEY: '{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"d"}',
  JWT_SIGNING_KID: 'k-1',
  TOKEN_ISSUER: 'https://api.preview.zuz.example',
  MARKET: 'IL',
  STAFF_JWKS: '{"keys":[{"kty":"EC","crv":"P-256","x":"x","y":"y","kid":"staff-1"}]}',
  PORT: '8080',
  PII_DATA_KEY: randomBytes(32).toString('base64'),
  PII_INDEX_KEY: randomBytes(32).toString('base64'),
};
const BINDINGS = {
  ses: { key: 'SES_TEMPLATES', env: { PROVIDER_NOTIFY_EMAIL: 'ses', SES_REGION: 'eu-west-1', SES_FROM: 'club@zuz.example', STAFF_ALERT_EMAIL: 'staff@zuz.example' } },
  'eum-sms': { key: 'EUM_SMS_TEMPLATES', env: { PROVIDER_NOTIFY_SMS: 'eum-sms', EUM_REGION: 'eu-west-1', EUM_ORIGINATION_IDENTITY: 'ZUZ' } },
  expo: { key: 'EXPO_TEMPLATES', env: { PROVIDER_NOTIFY_PUSH: 'expo', EXPO_ACCESS_TOKEN: 'expo-test' } },
};
const plain = (v) => JSON.parse(JSON.stringify(v));

/** An SES map of exactly `bytes` bytes, as a copy file and a document with no staff mail. */
const sized = (bytes) => {
  const mail = (html) => ({ en: { subject: 's', html }, he: { subject: 's', html: 'h' } });
  const empty = Buffer.byteLength(JSON.stringify({ 'a.b': mail('') }));
  return { review: REVIEW_MARK, staffMails: [], templates: { 'a.b': { email: mail('x'.repeat(bytes - empty)) } } };
};
const NO_MAILS = '## Zuz staff mails\n\n```json\n{}\n```\n';

test('each target loads through the config parser of its key', () => {
  for (const [target, { key, env: binding }] of Object.entries(BINDINGS)) {
    const { stdout, status } = tool('--target', target);
    assert.equal(status, 0, target);
    for (const load of [loadApiConfig, loadWorkerConfig]) assert.deepEqual(plain(load({ ...env, ...binding, [key]: stdout })[key]), JSON.parse(stdout), target);
  }
});

test('the SES map has every email template and the staff mails', () => {
  const map = JSON.parse(tool('--target', 'ses').stdout);
  assert.deepEqual(Object.keys(map).sort(), [...names('email'), ...STAFF_MAIL_TEMPLATES].sort());
  for (const name of names('email')) assert.deepEqual(map[name], copy.templates[name].email);
  const staff = staffMailCopy(doc, STAFF_MAIL_TEMPLATES);
  for (const name of STAFF_MAIL_TEMPLATES) assert.deepEqual(map[name], staff[name]);
});

test('the SMS and push maps have every template of their channel and no other', () => {
  for (const [target, channel] of [['eum-sms', 'sms'], ['expo', 'push']]) {
    const map = JSON.parse(tool('--target', target).stdout);
    assert.deepEqual(map, Object.fromEntries(names(channel).map((name) => [name, copy.templates[name][channel]])));
  }
});

test('the document must hold the staff mails the file names, each one and no other', () => {
  const block = (mails) => `## Zuz staff mails (T-1627)\n\n\`\`\`json\n${JSON.stringify(mails)}\n\`\`\`\n\n## Next\n`;
  assert.deepEqual(staffMailCopy(block({ 'z.a': 1 }), ['z.a']), { 'z.a': 1 });
  assert.throws(() => staffMailCopy(block({ 'z.a': 1 }), ['z.a', 'z.b']), /z\.b/);
  assert.throws(() => staffMailCopy(block({ 'z.a': 1, 'z.b': 1 }), ['z.a']), /z\.b/);
  assert.throws(() => staffMailCopy('## Next\n', []), /Zuz staff mails/);
  assert.throws(() => staffMailCopy(`${block({})}`.replace('## Next', '```json\n{}\n```'), []), /one json block/);
});

test('a map over 8192 bytes exits 1', () => {
  const fits = run(['--target', 'ses'], sized(8192), NO_MAILS);
  assert.equal(fits.code, 0);
  assert.equal(Buffer.byteLength(fits.out), 8192);
  const over = run(['--target', 'ses'], sized(8193), NO_MAILS);
  assert.equal(over.code, 1);
  assert.equal(over.out, '', 'a map that does not fit is not printed');
  assert.match(over.err, /8193 bytes/);
  const sms = (text) => ({ review: '', staffMails: [], templates: { 'a.b': { sms: { en: text, he: 'h' }, push: { title: { en: text, he: 'h' }, body: { en: 'b', he: 'h' } } } } });
  assert.equal(run(['--target', 'eum-sms'], sms('x'.repeat(8192)), NO_MAILS).code, 1);
  // The push map has no limit of its own in the configuration.
  assert.equal(run(['--target', 'expo'], sms('x'.repeat(8192)), NO_MAILS).code, 0);
  // The number is the configuration's own. The channel stays on the simulator, where the map is read but no template name is asked for.
  const load = (json) => loadApiConfig({ ...env, ...BINDINGS.ses.env, PROVIDER_NOTIFY_EMAIL: 'sim', STAFF_ALERT_EMAIL: undefined, SES_TEMPLATES: json });
  const json = (bytes) => JSON.stringify({ 'a.b': sized(bytes).templates['a.b'].email });
  assert.doesNotThrow(() => load(json(8192)));
  assert.throws(() => load(json(8193)), /8193 bytes, over the 8192/);
  // Bytes, not characters: a Hebrew letter is two.
  assert.equal(run(['--target', 'eum-sms'], sms('א'.repeat(4100)), NO_MAILS).code, 1);
});

test('the output is JSON only', () => {
  for (const target of Object.keys(BINDINGS)) {
    const { stdout, stderr } = tool('--target', target);
    assert.equal(stdout, JSON.stringify(JSON.parse(stdout)), target);
    assert.match(stderr, new RegExp(`${BINDINGS[target].key}: ${Buffer.byteLength(stdout)} bytes`), target);
  }
});

test('an unknown target is refused', () => {
  for (const args of [['--target', 'postmark'], ['--target', 'constructor'], ['--target'], [], ['ses'], ['--list', 'ses'], ['--target', 'ses', '--list']]) {
    const { stdout, stderr, status } = tool(...args);
    assert.equal(status, 2, args.join(' '));
    assert.equal(stdout, '', args.join(' '));
    assert.match(stderr, /--target ses\|eum-sms\|expo/, args.join(' '));
  }
});

test('a draft prints the notice on standard error and still exits 0', () => {
  const { stdout, stderr, status } = tool('--target', 'ses');
  assert.equal(status, 0);
  assert.match(stderr, /draft/i);
  assert.ok(stderr.includes(REVIEW_MARK));
  assert.ok(!stdout.includes(REVIEW_MARK));
  // Any review state is told; only a file with none is not.
  assert.match(run(['--target', 'ses'], { ...sized(200), review: 'half read' }, NO_MAILS).err, /half read/);
  assert.doesNotMatch(run(['--target', 'ses'], { ...sized(200), review: '' }, NO_MAILS).err, /draft/i);
});

test('--list prints template, channel and byte size', () => {
  const { stdout, status } = tool('--list');
  assert.equal(status, 0);
  const rows = stdout.trimEnd().split('\n').map((l) => l.split(/\s+/));
  const staff = staffMailCopy(doc, STAFF_MAIL_TEMPLATES);
  const expected = [
    ...['email', 'push', 'sms'].flatMap((channel) => names(channel).map((name) => [name, channel, String(Buffer.byteLength(JSON.stringify(copy.templates[name][channel])))])),
    ...STAFF_MAIL_TEMPLATES.map((name) => [name, 'email', String(Buffer.byteLength(JSON.stringify(staff[name])))]),
  ];
  assert.deepEqual(rows.sort(), expected.sort());
});

test('the tool started through a linked path prints the same map', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notify-copy-'));
  try {
    const link = join(dir, 'link.mjs');
    symlinkSync(TOOL, link);
    const { stdout, status } = spawnSync(process.execPath, [link, '--target', 'ses'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    assert.equal(status, 0);
    assert.equal(stdout, tool('--target', 'ses').stdout);
    assert.notEqual(stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
