// T-0677: the admin shell shares the console's look. The areas live in one list (nav.ts), the layout imports the token
// variables and a stylesheet instead of building CSS from literals, and the home tiles use the shared stat classes. These
// are source and data checks (the admin tests are logic tests; they do not render pages).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';
import { staffSigner } from '../auth/staff-token.ts';
import { AdminDataError } from '../data/types.ts';
import { httpAdminData } from '../data/http.ts';
import { AREAS, areaLabel, visibleAreas } from './nav.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => fs.readFileSync(path.resolve(here, rel), 'utf8');
const layout = read('../../app/layout.tsx');
const styles = read('../../app/styles.css');
const home = read('../../app/page.tsx');
const tokens = read('../../../../packages/tokens/dist/css/tokens.css');

describe('admin navigation (T-0677)', () => {
  it('lists the areas once, each with a unique code, a label and an absolute href', () => {
    // T-1496 adds A14 (Team, admins only) after A12; A13 is the plans screen's own code in the spec (T-0933).
    // T-1139 deliberately adds A10 (referral codes) and A11 (qualification review), the two unused codes between A09 and A12; every other code and its order is unchanged.
    expect(AREAS.map((a) => a.code)).toEqual(['A01', 'A02', 'A03', 'A04', 'A05', 'A05.1', 'A06', 'A07', 'A08', 'A09', 'A10', 'A11', 'A12', 'A14', 'A15', 'A16', 'A17']);
    expect(new Set(AREAS.map((a) => a.href)).size).toBe(AREAS.length);
    for (const a of AREAS) {
      expect(a.label.length).toBeGreaterThan(2);
      expect(a.href.startsWith('/')).toBe(true);
    }
    expect(AREAS.filter((a) => a.href === '/rates')).toEqual([{ code: 'A15', label: 'Club FX rates', href: '/rates' }]); // T-1804
    expect(AREAS.filter((a) => a.href === '/webhooks')).toEqual([{ code: 'A16', label: 'Webhooks', href: '/webhooks', roles: ['admin'] }]); // T-1829
    expect(AREAS.filter((a) => a.href === '/assistants')).toEqual([{ code: 'A17', label: 'Assistant clients', href: '/assistants', roles: ['support', 'ops', 'finance', 'compliance', 'admin'] }]); // T-1875
    expect(AREAS.filter((a) => a.href === '/addon-orders')).toEqual([{ code: 'A05.1', label: 'Add-on orders', href: '/addon-orders', roles: ['support', 'ops', 'finance'] }]); // T-1841
    expect(areaLabel('A01')).toBe('Customer 360');
    expect(areaLabel('A99')).toBeUndefined();
    expect(areaLabel('A10')).toBe('Referral codes');
    expect(areaLabel('A11')).toBe('Qualification review');
  });
});

describe('admin navigation by staff role (T-1139)', () => {
  const hrefs = (roles: readonly string[]) => visibleAreas(roles).map((a) => a.href);

  it('shows the referrals entry to every staff role, including a staff member with no role claim, linking to /referrals', () => {
    for (const roles of [[], ['ops'], ['finance'], ['support'], ['compliance'], ['ops', 'compliance']]) expect(hrefs(roles), roles.join(',')).toContain('/referrals');
    expect(visibleAreas([]).find((a) => a.href === '/referrals')?.label).toBe('Referral codes');
  });

  it('shows the qualification entry to the compliance role only, as the API gate does, linking to /qualification', () => {
    expect(hrefs(['compliance'])).toContain('/qualification');
    expect(hrefs(['ops', 'compliance'])).toContain('/qualification');
    for (const roles of [[], ['ops'], ['finance'], ['support'], ['admin'], ['Compliance'], ['compliance-lite']]) expect(hrefs(roles), roles.join(',')).not.toContain('/qualification');
    expect(visibleAreas(['compliance']).find((a) => a.href === '/qualification')?.label).toBe('Qualification review');
  });

  it('keeps the unrestricted areas visible to everyone, in the pinned order, with the two new entries before the ops queue', () => {
    const open = ['/catalogue', '/plans', '/providers', '/institutions', '/ops', '/rates'];
    for (const roles of [[], ['support'], ['ops'], ['finance'], ['compliance'], ['admin']]) expect(hrefs(roles).filter((h) => open.includes(h)), roles.join(',')).toEqual(open);
    expect(hrefs(['compliance'])).toEqual(['/customers', '/compliance', '/compliance/complaints', '/catalogue', '/plans', '/providers', '/institutions', '/referrals', '/qualification', '/ops', '/rates', '/assistants']);
    expect(hrefs([])).toEqual(['/catalogue', '/plans', '/providers', '/institutions', '/referrals', '/ops', '/rates']);
  });

  it('shows the team entry to the admin role only, as the API gate does, linking to /team (T-1496)', () => {
    expect(hrefs(['admin'])).toContain('/team');
    expect(hrefs(['ops', 'admin'])).toContain('/team');
    for (const roles of [[], ['finance'], ['ops'], ['support'], ['compliance'], ['Admin'], ['administrator']]) expect(hrefs(roles), roles.join(',')).not.toContain('/team');
    expect(visibleAreas(['admin']).find((a) => a.href === '/team')?.label).toBe('Team');
    expect(areaLabel('A14')).toBe('Team');
  });

  it('shows the ledger entry to the finance role only, as the API gate does, linking to /ledger (T-1809)', () => {
    expect(hrefs(['finance'])).toContain('/ledger');
    expect(hrefs(['support', 'finance'])).toContain('/ledger');
    for (const roles of [[], ['support'], ['ops'], ['compliance'], ['admin']]) expect(hrefs(roles), roles.join(',')).not.toContain('/ledger');
    expect(areaLabel('A04')).toBe('Ledger explorer');
  });

  it('shows the webhooks entry to the admin role only, as the API gate does, linking to /webhooks (T-1829)', () => {
    expect(hrefs(['admin']).filter((h) => h === '/webhooks')).toHaveLength(1);
    expect(hrefs(['ops', 'admin'])).toContain('/webhooks');
    for (const roles of [[], ['finance'], ['ops'], ['support'], ['compliance'], ['Admin']]) expect(hrefs(roles), roles.join(',')).not.toContain('/webhooks');
    expect(areaLabel('A16')).toBe('Webhooks');
  });

  it('shows the add-on orders entry, after the catalogue, to the roles the API reads them for (T-1841)', () => {
    for (const role of ['support', 'ops', 'finance']) expect(hrefs([role]).indexOf('/addon-orders'), role).toBe(hrefs([role]).indexOf('/catalogue') + 1);
    for (const roles of [[], ['compliance'], ['admin']]) expect(hrefs(roles), roles.join(',')).not.toContain('/addon-orders');
    const readers = /const READERS = \[([^\]]*)\] as const;/.exec(read('../../../api/src/admin/addon-orders.ts'))![1]!;
    expect(AREAS.find((a) => a.href === '/addon-orders')?.roles).toEqual([...readers.matchAll(/'([a-z]+)'/g)].map((x) => x[1]!));
    expect(fs.existsSync(path.resolve(here, '../../app/addon-orders/page.tsx'))).toBe(true);
  });

  it('does not mutate the area list', () => {
    const before = AREAS.map((a) => a.code).join();
    visibleAreas([]);
    expect(AREAS.map((a) => a.code).join()).toBe(before);
  });
});

// T-1636: the entries behind role-gated API calls show only to the roles those calls accept.
describe('admin navigation names the roles the API asks for (T-1636)', () => {
  const hrefs = (roles: readonly string[]) => visibleAreas(roles).map((a) => a.href);
  const shared = ['/catalogue', '/plans', '/providers', '/institutions', '/referrals', '/ops', '/rates'];
  const customerSide = ['/customers', '/compliance/complaints'];

  it('(a) lists exactly the hrefs each role sees, in the pinned order', () => {
    expect(hrefs(['support'])).toEqual(['/customers', '/compliance/complaints', '/catalogue', '/addon-orders', '/plans', '/providers', '/institutions', '/referrals', '/ops', '/rates', '/assistants']);
    expect(hrefs(['ops'])).toEqual(['/customers', '/compliance/complaints', '/catalogue', '/addon-orders', '/plans', '/providers', '/institutions', '/referrals', '/ops', '/rates', '/assistants']);
    expect(hrefs(['finance'])).toEqual(['/customers', '/compliance', '/compliance/complaints', '/ledger', '/catalogue', '/addon-orders', '/plans', '/providers', '/institutions', '/referrals', '/ops', '/rates', '/assistants']);
    expect(hrefs(['compliance'])).toEqual(['/customers', '/compliance', '/compliance/complaints', '/catalogue', '/plans', '/providers', '/institutions', '/referrals', '/qualification', '/ops', '/rates', '/assistants']);
    expect(hrefs(['admin'])).toEqual(['/customers', '/compliance', '/compliance/complaints', '/catalogue', '/plans', '/providers', '/legal', '/institutions', '/referrals', '/ops', '/team', '/rates', '/webhooks', '/assistants']);
    expect(hrefs([])).toEqual(shared);
  });

  it('(b) the role sets equal the API sets named in handlers.ts', () => {
    const api = read('../../../api/src/admin/handlers.ts');
    const set = (name: string) => {
      const m = api.match(new RegExp(`const ${name} = \\[([^\\]]*)\\] as const;`));
      expect(m, name).not.toBeNull();
      return [...m![1]!.matchAll(/'([a-z]+)'/g)].map((x) => x[1]!).sort();
    };
    const roles = (code: string) => [...(AREAS.find((a) => a.code === code)?.roles ?? ['<none>'])].sort();
    expect(roles('A01')).toEqual(set('CUSTOMER_ROLES'));
    expect(roles('A03')).toEqual(set('COMPLAINT_ROLES'));
    expect(roles('A02')).toEqual(set('ALERT_ROLES'));
    // T-1809: both ledger reads ask for the finance role.
    const reads = [...read('../../../api/src/ledger/read.ts').matchAll(/requireStaff\(req, '([a-z]+)'\)/g)].map((m) => m[1]!);
    expect(reads).toHaveLength(2);
    expect(roles('A04')).toEqual([...new Set(reads)]);
    // T-1875: the list's role set; the two writes ask for less and the page offers their forms to those roles only.
    const assistants = read('../../../api/src/admin/assistants.ts');
    const listed = assistants.match(/const READ_ROLES = \[([^\]]*)\] as const;/);
    expect(listed).not.toBeNull();
    expect(roles('A17')).toEqual([...listed![1]!.matchAll(/'([a-z]+)'/g)].map((x) => x[1]!).sort());
  });

  it('(c) finance sees customers, alerts and complaints but not legal or team; support sees customers and complaints but not alerts', () => {
    const finance = hrefs(['finance']);
    for (const h of ['/customers', '/compliance', '/compliance/complaints']) expect(finance).toContain(h);
    for (const h of ['/legal', '/team']) expect(finance).not.toContain(h);
    const support = hrefs(['support']);
    for (const h of customerSide) expect(support).toContain(h);
    expect(support).not.toContain('/compliance');
  });

  it('(c) the legal entry is admin only and a staff member with no role sees none of the gated entries', () => {
    expect(hrefs(['admin'])).toContain('/legal');
    for (const roles of [[], ['ops'], ['finance'], ['support'], ['compliance']]) expect(hrefs(roles), roles.join(',')).not.toContain('/legal');
    expect(hrefs([])).not.toContain('/customers');
  });
});

// A hidden entry is a convenience, not a gate: the page is still reachable by URL, so the API's answer is the security. These
// drive the real data layer with an API that answers 403 and show the pages' calls fail closed instead of returning rows.
describe('the pages do not rely on the navigation for security (T-1139)', () => {
  const forbidden = async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const signer = await staffSigner(await exportJWK(privateKey), 'admin-1');
    const fetchImpl: typeof globalThis.fetch = async () => Response.json({ type: 'about:blank', title: 'Forbidden', status: 403, code: 'FORBIDDEN', detail: 'Needs one of: compliance' }, { status: 403, headers: { 'content-type': 'application/problem+json' } });
    return httpAdminData({ apis: { IL: 'https://api-il.zuz.example/v1', US: 'https://api-us.zuz.example/v1' }, signer, actor: async () => ({ subject: 'zvi', roles: ['support'] }), fetch: fetchImpl });
  };

  it('a staff member without the role gets FORBIDDEN from the qualification and referral calls, never rows', async () => {
    const data = await forbidden();
    await expect(data.listQualifications()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(data.listReferrals()).rejects.toBeInstanceOf(AdminDataError);
    await expect(data.listReferrals()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('the qualification page shows the denial, and the referrals page lets a 403 propagate rather than render it as an empty or off page', () => {
    const qualification = read('../../app/qualification/page.tsx');
    const referrals = read('../../app/referrals/page.tsx');
    expect(qualification).toMatch(/e\.code === 'FORBIDDEN'\) denied = true/);
    expect(qualification).toContain('Only the compliance role may review qualifications.');
    expect(referrals).toMatch(/e\.code === 'UNAVAILABLE' \|\| e\.code === 'INVALID'/);
    expect(referrals).not.toContain('FORBIDDEN');
  });
});

describe('admin shell styles (T-0677)', () => {
  it('the layout builds no stylesheet and has no colour literal; it imports the token variables, the stylesheet and the area list', () => {
    expect(layout).not.toMatch(/<style\b/);
    expect(layout).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
    expect(layout).toMatch(/import '@zuz\/tokens\/css';/);
    expect(layout).toMatch(/import '\.\/styles\.css';/);
    expect(layout).toMatch(/from '\.\.\/src\/ui\/nav\.ts'/);
    // T-1139: the shell shows only the areas the signed-in staff member's roles allow.
    expect(layout).toMatch(/visibleAreas\(actor \? actor\.roles : \[\]\)/);
  });

  it('the stylesheet reads only token variables, defines every one it reads, and keeps the classes the pages use', () => {
    expect(styles).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
    const used = [...styles.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]!);
    const defined = new Set([...tokens.matchAll(/(--[a-z0-9-]+)\s*:/g), ...styles.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1]!));
    expect(used.length).toBeGreaterThan(20);
    expect(used.filter((v) => !defined.has(v))).toEqual([]);
    for (const cls of ['.shell', '.banner', '.tag', '.tag.red', '.tag.amber', '.tag.green', '.button', 'button.primary', 'button.danger', '.card', '.grid', '.muted', 'form.inline', '.stats', '.stat', ':focus-visible']) expect(styles, cls).toContain(cls);
  });

  it('the home page shows its counts as stat tiles', () => {
    expect(home).toMatch(/className="stats"/);
    expect(home.match(/className="stat"/g)?.length).toBe(3);
  });
});
