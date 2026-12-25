// T-1627 (a), (g): the copy for the three `zuz_staff.*` mails lives in docs/setup/notify-aws.md ("Zuz staff mails"). It must load through the
// config's own SES_TEMPLATES parser, cover exactly the staff mails the API and the worker send (found by scanning the source, so a new staff
// mail without copy fails here), use only the data keys each send passes, and leave room in the 8 KB environment map.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadApiConfig, loadWorkerConfig, STAFF_MAIL_TEMPLATES } from './config.ts';
import { loadNoticeCopy, templatesFor } from './notify/copy.ts';
import { ROOT, sends } from './notify/copy-scan.ts';

const read = (p: string): string => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** The one fenced JSON block of the "Zuz staff mails" section. */
function docBlock(): string {
  const section = read('docs/setup/notify-aws.md').split(/^## Zuz staff mails.*$/m)[1]?.split(/^## /m)[0];
  if (!section) throw new Error('no "Zuz staff mails" section in docs/setup/notify-aws.md');
  const blocks = [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1] ?? '');
  if (blocks.length !== 1) throw new Error(`expected one json block, found ${blocks.length}`);
  return blocks[0]!;
}

/** Every `zuz_staff.*` mail a source sends: template name to the data keys of its send. */
function sentStaffMails(): Map<string, string[]> {
  const { sent, unread } = sends();
  if (unread.length > 0) throw new Error(`a send this scan cannot read: ${unread.join('; ')}`);
  return new Map(sent.filter((s) => s.template.startsWith('zuz_staff.')).map((s) => [s.template, [...s.keys]]));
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
/** A bound provider's map also names every email template of the notice copy (T-2174); the staff block stands beside them. */
const others = Object.fromEntries(templatesFor(loadNoticeCopy(), 'email').map((name) => [name, { en: { subject: 's', html: 'h' }, he: { subject: 's', html: 'h' } }]));
const ses = (templates: string) => ({ ...env, PROVIDER_NOTIFY_EMAIL: 'ses', SES_REGION: 'il-central-1', SES_FROM: 'club@zuz.example', SES_TEMPLATES: JSON.stringify({ ...others, ...(JSON.parse(templates) as object) }), STAFF_ALERT_EMAIL: 'staff-alerts@zuz.example' });
/** The templates of a loaded map that the staff block put there. */
const fromBlock = <T>(map: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(map).filter(([name]) => !Object.hasOwn(others, name)));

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
      expect(Object.keys(fromBlock(c.SES_TEMPLATES ?? {})).sort()).toEqual([...sentStaffMails().keys()].sort());
    }
  });

  it('holds exactly the staff templates the source sends, both locales, in the same English copy', () => {
    const map = fromBlock(loadApiConfig(ses(docBlock())).SES_TEMPLATES!);
    expect(Object.keys(map).sort()).toEqual([...sentStaffMails().keys()].sort());
    for (const [name, t] of Object.entries(map)) expect(t.he, `${name}: he carries the English copy`).toEqual(t.en);
  });

  it('every placeholder is a data key its send passes, and each key the send passes is used', () => {
    const map = fromBlock(loadApiConfig(ses(docBlock())).SES_TEMPLATES!);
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
