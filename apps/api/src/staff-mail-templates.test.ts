// T-1627 (a), (g): the copy for the three `zuz_staff.*` mails lives in docs/setup/notify-aws.md ("Zuz staff mails"). It must load through the
// config's own SES_TEMPLATES parser, cover exactly the staff mails the API and the worker send (found by scanning the source, so a new staff
// mail without copy fails here), use only the data keys each send passes, and leave room in the 8 KB environment map.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadApiConfig, loadWorkerConfig, STAFF_MAIL_TEMPLATES } from './config.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string): string => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** The one fenced JSON block of the "Zuz staff mails" section. */
function docBlock(): string {
  const section = read('docs/setup/notify-aws.md').split(/^## Zuz staff mails.*$/m)[1]?.split(/^## /m)[0];
  if (!section) throw new Error('no "Zuz staff mails" section in docs/setup/notify-aws.md');
  const blocks = [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1] ?? '');
  if (blocks.length !== 1) throw new Error(`expected one json block, found ${blocks.length}`);
  return blocks[0]!;
}

/** Non-test sources of the API and the worker. */
function sources(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(rel);
      } else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) out.push({ file: rel, text: read(rel) });
    }
  };
  walk('apps/api/src');
  walk('apps/worker/src');
  return out;
}

/** The text of the `{ ... }` that opens at `from` (the index of its `{`). */
function braced(text: string, from: number): string {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(from, i + 1);
  }
  throw new Error('unbalanced braces');
}

/** The top-level keys of an object literal: `{ a, b: x, c: { d } }` gives a, b, c. */
function topKeys(literal: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let token = '';
  let inValue = false;
  const flush = (): void => {
    const m = /^\s*(\w+)\s*$/.exec(token);
    if (m) keys.push(m[1]!);
    token = '';
    inValue = false;
  };
  for (const ch of literal) {
    if ('{(['.includes(ch)) depth++;
    else if ('})]'.includes(ch)) {
      depth--;
      if (depth === 0) flush();
    } else if (depth === 1 && ch === ',') flush();
    else if (depth === 1 && ch === ':' && !inValue) {
      flush();
      inValue = true;
      token = '';
    }
    if (depth >= 1 && !inValue && !'{'.includes(ch) && !(depth === 1 && ch === ',')) token += ch;
  }
  return keys;
}

/** Every `zuz_staff.*` mail a source sends: template name to the data keys of its send. */
function sentStaffMails(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const { text } of sources()) {
    const consts = new Map([...text.matchAll(/const (\w+)\s*=\s*'(zuz_staff\.\w+)'/g)].map((m) => [m[1]!, m[2]!] as const));
    for (const m of text.matchAll(/template:\s*('zuz_staff\.\w+'|\w+)/g)) {
      const raw = m[1]!;
      const name = raw.startsWith("'") ? raw.slice(1, -1) : consts.get(raw);
      if (!name?.startsWith('zuz_staff.')) continue;
      const rest = text.slice(m.index!);
      const at = rest.search(/data:\s*\{/);
      if (at < 0) throw new Error(`${name} is sent with no data literal this scan can read`);
      found.set(name, topKeys(braced(rest, rest.indexOf('{', at))));
    }
  }
  return found;
}

const env = {
  APP_ENV: 'preview',
  DATABASE_URL: 'postgres://club_app@db.internal:5432/club',
  PROVIDER_MODE_DEFAULT: 'sim',
  JWT_SIGNING_KEY: '{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"d"}',
  JWT_SIGNING_KID: 'k-1',
  TOKEN_ISSUER: 'https://api.preview.zuzime.com',
  MARKET: 'IL',
  STAFF_JWKS: '{"keys":[{"kty":"EC","crv":"P-256","x":"x","y":"y","kid":"staff-1"}]}',
  PORT: '8080',
  PII_DATA_KEY: randomBytes(32).toString('base64'),
  PII_INDEX_KEY: randomBytes(32).toString('base64'),
};
const ses = (templates: string) => ({ ...env, PROVIDER_NOTIFY_EMAIL: 'ses', SES_REGION: 'il-central-1', SES_FROM: 'club@zuz.example', SES_TEMPLATES: templates, STAFF_ALERT_EMAIL: 'staff-alerts@zuz.example' });

describe('Zuz staff mail templates (T-1627)', () => {
  it('the scan finds the three staff mails the code sends, and the config list names the same three', () => {
    const sent = sentStaffMails();
    expect([...sent.keys()].sort()).toEqual(['zuz_staff.founding_issued', 'zuz_staff.sign_in_failures', 'zuz_staff.suspended']);
    expect(sent.get('zuz_staff.sign_in_failures')?.sort()).toEqual(['displayName', 'staffId']);
    expect(sent.get('zuz_staff.suspended')?.sort()).toEqual(['actorId', 'staffId']);
    expect(sent.get('zuz_staff.founding_issued')?.sort()).toEqual(['displayName', 'expiresAt', 'inviteId']);
    expect([...STAFF_MAIL_TEMPLATES].sort()).toEqual([...sent.keys()].sort());
  });

  it('the block parses with the config SES_TEMPLATES parser, API and worker, and satisfies the boot rule', () => {
    const block = docBlock();
    for (const load of [loadApiConfig, loadWorkerConfig]) {
      const c = load(ses(block));
      expect(Object.keys(c.SES_TEMPLATES ?? {}).sort()).toEqual([...sentStaffMails().keys()].sort());
    }
  });

  it('holds exactly the staff templates the source sends, both locales, in the same English copy', () => {
    const map = loadApiConfig(ses(docBlock())).SES_TEMPLATES!;
    expect(Object.keys(map).sort()).toEqual([...sentStaffMails().keys()].sort());
    for (const [name, t] of Object.entries(map)) expect(t.he, `${name}: he carries the English copy`).toEqual(t.en);
  });

  it('every placeholder is a data key its send passes, and each key the send passes is used', () => {
    const map = loadApiConfig(ses(docBlock())).SES_TEMPLATES!;
    const sent = sentStaffMails();
    for (const [name, t] of Object.entries(map)) {
      for (const locale of ['en', 'he'] as const) {
        const parts = [t[locale].subject, t[locale].html, t[locale].text ?? ''];
        const used = new Set(parts.flatMap((p) => [...p.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!)));
        const allowed = new Set(sent.get(name));
        for (const u of used) expect(allowed.has(u), `${name}.${locale} uses {{${u}}} which its send does not pass`).toBe(true);
        for (const k of allowed) expect(used.has(k), `${name}.${locale} never shows ${k}`).toBe(true);
        expect(parts.join(' '), `${name} carries no member data or address`).not.toMatch(/@|\{\{(email|phone|code|token)\}\}/);
        expect(t[locale].subject, name).not.toContain('{{');
      }
    }
  });

  it('is under 2 048 bytes, leaving room in the 8 KB environment map', () => {
    expect(Buffer.byteLength(docBlock())).toBeLessThan(2048);
    expect(Buffer.byteLength(JSON.stringify(JSON.parse(docBlock())))).toBeLessThan(2048);
  });

  it('a block missing one staff template does not satisfy the boot rule (the test above is not vacuous)', () => {
    const map = JSON.parse(docBlock()) as Record<string, unknown>;
    delete map['zuz_staff.suspended'];
    map['auth.otp'] = { en: { subject: 's', html: 'h' }, he: { subject: 's', html: 'h' } };
    expect(() => loadApiConfig(ses(JSON.stringify(map)))).toThrow(/zuz_staff\.suspended/);
  });
});

describe('RUN-14 says the sign-in failures page (T-1627 g)', () => {
  const run14 = read('docs/runbooks/RUN-14-zuz-staff-access.md');
  it('no longer claims there is no alarm for the sign-in failures, nor that the templates are missing', () => {
    expect(run14).not.toMatch(/There is no CloudWatch alarm for these mails/);
    expect(run14).not.toMatch(/no `zuz_staff\.\*` template exists/);
    expect(run14).not.toMatch(/until the `zuz_staff\.\*` SES templates exist/i);
    expect(run14).toContain('"Zuz staff sign-in failures"');
    expect(run14).toContain('docs/setup/notify-aws.md');
  });
});
