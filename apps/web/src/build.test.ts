// Builds the real static site against a fixture legal API (T-0048) and checks what it wrote. Each `next build` takes a few seconds.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_IDS } from './app-ids.ts';
import { buildFixture, fixtureItems, type FixtureBuild } from './build-fixture.ts';
import { COPY, offersIn } from './copy.ts';
import { DOC_KEYS, OPTIONAL_DOC_KEYS } from './legal.ts';
import { auditCss, auditHtml, internalPaths, unresolvedPaths, webOriginPaths } from './static-audit.ts';

// The store listing's text and URLs (T-1262): every address it gives on the product's own origin must be a page of this site.
const LISTING: Record<string, unknown> = JSON.parse(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../mobile/store/listing.json'), 'utf8'));
const PRODUCT_ORIGIN = new URL(String(LISTING.marketingUrl)).origin;

/** The pages of a build: the html files, as the paths a browser asks for. */
const pagesOf = (site: FixtureBuild) => site.files.filter((f) => f.endsWith('.html') && !f.startsWith('server/') && !f.startsWith('cache/'));

/** A link can still reach these three, so they keep their words (T-2313). */
const KEEP_THEIR_WORDS = ['r.html', 'payment/done.html', 'payment/not-completed.html'];

/** What a page offers that phase 1 does not do: read in the markup (a description, a `data-` text) and in the text without its tags. */
const offersOnPage = (html: string): string[] => {
  // The join page says that the person does NOT add money: these two sentences, word for word, are the one exception.
  const rest = ['An organization funds the account, so you do not add money.', 'ארגון מממן את החשבון, ולכן אין צורך להוסיף כסף.'].reduce((h, line) => h.replaceAll(line, ''), html);
  return [...new Set([rest, rest.replace(/<[^>]*>/g, ' ')].flatMap(offersIn))];
};

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
delete process.env.JOIN_NOTICE; // the fixture build inherits the environment, and these tests set their own

const HOSTILE = 'Intro\n<script>alert(1)</script> <img src=x onerror=alert(2)> **bold** [link](https://evil.test) &amp; "quoted"';
const builds: FixtureBuild[] = [];
const track = (b: FixtureBuild) => (builds.push(b), b);
afterAll(() => builds.forEach((b) => b.cleanup()));

describe('the static site, built from a fixture legal API', () => {
  let site: FixtureBuild;
  beforeAll(async () => {
    site = track(await buildFixture({ items: fixtureItems({ termsBody: HOSTILE }) }));
  }, 240_000);

  it('builds, with one page per legal kind plus the landing, support, delete-account and legal index pages', () => {
    expect(site.code, site.output).toBe(0);
    for (const f of ['index.html', 'support.html', 'r.html', 'legal.html', 'delete-account.html', ...DOC_KEYS.map((k) => `legal/${k}.html`)]) expect(site.files, f).toContain(f);
  });

  it('renders a document body as escaped plain text: nothing in it becomes markup', () => {
    const html = site.read('legal/terms.html');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(2)&gt;');
    expect(html).toContain('**bold** [link](https://evil.test)');
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<img');
    expect(html).not.toMatch(/<a [^>]*evil\.test/);
  });

  it('carries both languages in every legal page, each with its own lang and dir, and a default of English left to right', () => {
    const html = site.read('legal/terms.html');
    expect(html).toMatch(/^<!DOCTYPE html><html lang="en" dir="ltr"/);
    expect(html).toContain('<section lang="en" dir="ltr"');
    expect(html).toContain('<section lang="he" dir="rtl"');
    expect(html).toContain('terms title');
    expect(html).toContain('terms כותרת');
    expect(html).toContain('גוף terms.');
    expect(html).toContain('hash-terms');
    expect(html).toContain('2026-03-04');
    // the language switch the mobile link shape relies on: same-origin script, no inline code needed
    expect(html).toContain('<script src="/lang.js">');
    expect(site.read('lang.js')).toContain("get('lang')");
  });

  it('answers the mobile link shape /legal/<docKey>?lang=<locale> with a page that exists for every kind', () => {
    for (const k of DOC_KEYS) expect(site.read(`legal/${k}.html`)).toContain(`hash-${k}`);
    const index = site.read('legal.html');
    for (const k of DOC_KEYS) for (const lang of ['en', 'he']) expect(index).toContain(`href="/legal/${k}?lang=${lang}"`);
  });

  it('landing and support are bilingual, link to support, and take the address from the config constant', () => {
    const landing = site.read('index.html');
    expect(landing).toContain('<section lang="he" dir="rtl"');
    expect(landing).toContain('href="/support"');
    expect(site.read('support.html')).toMatch(/href="mailto:support@zuzime\.com"/);
  });

  it('no built page offers what phase 1 does not do, in either language, and none names the banking partner or a wallet brand (T-2313)', () => {
    const pages = pagesOf(site);
    expect(pages).toEqual(expect.arrayContaining(['index.html', 'support.html', 'welcome.html', 'delete-account.html', 'legal.html', 'auth/social.html', ...KEEP_THEIR_WORDS]));
    for (const f of pages) {
      const html = site.read(f);
      if (!KEEP_THEIR_WORDS.includes(f)) expect(offersOnPage(html), f).toEqual([]);
      expect(html, f).not.toMatch(/crowded/i);
      expect(html, f).not.toMatch(/(?:apple|google|samsung) (?:pay|wallet)/i);
    }
  });

  it('the check of the built pages bites: a planted "send money" fails, in the text, across tags, and in the description (T-2313)', () => {
    const html = site.read('index.html');
    expect(offersOnPage(html.replace('</main>', '<p>Send money</p></main>'))).toEqual(['send money']);
    expect(offersOnPage(html.replace('</main>', '<p><b>Send</b> money</p></main>'))).toEqual(['send money']);
    expect(offersOnPage(html.replace('</main>', '<p>אפשר לשלוח כסף</p></main>'))).toEqual(['send money']);
    expect(offersOnPage(html.replace(/(<meta name="description" content=")/, '$1Send money. '))).toEqual(['send money']);
  });

  it('the landing line is on the landing page in both languages, and the English one is the description for search (T-2313)', () => {
    const html = site.read('index.html');
    for (const lang of ['en', 'he'] as const) expect(html).toContain(`<p class="lead">${COPY[lang].tagline}</p>`);
    expect(html).toContain(`<meta name="description" content="${COPY.en.tagline}"`);
  });

  it('the two association files parse as JSON and name the ids of the one config module', () => {
    const aasa = JSON.parse(site.read('.well-known/apple-app-site-association')) as { webcredentials: { apps: string[] }; applinks: { details: { appIDs: string[] }[] } };
    const appId = `${APP_IDS.appleTeamId}.${APP_IDS.iosBundleId}`;
    expect(aasa.webcredentials.apps).toEqual([appId]);
    expect(aasa.applinks.details[0]?.appIDs).toEqual([appId]);
    const links = JSON.parse(site.read('.well-known/assetlinks.json')) as { target: { package_name: string; sha256_cert_fingerprints: string[] } }[];
    expect(links[0]?.target.package_name).toBe(APP_IDS.androidPackage);
    expect(links[0]?.target.sha256_cert_fingerprints).toEqual([...APP_IDS.androidCertSha256]);
  });

  it('the association-only publish (T-1903) renders assetlinks.json byte for byte as the full build does', () => {
    const out = mkdtempSync(path.join(tmpdir(), 'zuz-assoc-'));
    try {
      const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../tools/release/render-associations.mjs');
      execFileSync(process.execPath, [script, out], { env: { ...process.env, ENVIRONMENT: 'staging' } });
      expect(readFileSync(path.join(out, 'assetlinks.json')).equals(Buffer.from(site.read('.well-known/assetlinks.json')))).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('a local build without STRIPE_APPLE_PAY_DOMAIN_FILE writes no Stripe file', () => {
    expect(site.files.some((f) => f.includes('apple-developer-merchantid-domain-association'))).toBe(false);
  });

  it('the request-link page (T-1109) is static and bilingual: generic text without JavaScript, one same-origin script, the join link, no token and no inline code', () => {
    const html = site.read('r.html');
    expect(html).toContain('<section lang="en" dir="ltr"');
    expect(html).toContain('<section lang="he" dir="rtl"');
    expect(html).toContain('Someone has asked you for money');
    expect(html).toContain('מישהו ביקש ממך כסף');
    expect(html).toMatch(/href="https:\/\/zuzime\.com\/"/); // the join link comes from site config
    expect(html).toContain('<script src="/request-link.js"');
    expect(html).toContain('data-api="http://127.0.0.1'); // the build's API base, the one place the page talks to
    expect(html).toContain('name="robots" content="noindex'); // a link is not for search engines
    expect(html).not.toMatch(/<script>[^<]*(?:fetch|request-links)/); // the page's own code is the same-origin file, never inline (Next's own bootstrap is the known exception, README)
    expect(html).not.toMatch(/\bhref="[^"]*[?#][^"]*token/i);
    expect(site.read('request-link.js')).toContain("'/p2p/request-links/'");
  });

  it('the sign-in return page (T-2128) is static and bilingual, runs no script of its own beyond /lang.js, sends no referrer and is not indexed', () => {
    expect(site.files).toContain('auth/social.html');
    const html = site.read('auth/social.html');
    expect(html).toContain('<section lang="en" dir="ltr"');
    expect(html).toContain('<section lang="he" dir="rtl"');
    expect(html).toContain('Go back to the Zuz app and try again.');
    expect(html).toContain('חזרו לאפליקציית Zuz ונסו שוב.');
    expect([...html.matchAll(/<meta name="referrer" content="([^"]*)"/g)].map((m) => m[1])).toEqual(['no-referrer']);
    expect(html).toContain('name="robots" content="noindex');
    expect(html).not.toMatch(/http-equiv="refresh"|<form\b/i);
    // Next puts its own bootstrap on every page (README): beside that, the one script is the shared language one.
    const sources = (page: string) => [...page.matchAll(/<script\b[^>]*\ssrc="([^"]*)"/g)].map((m) => m[1]!);
    expect(sources(html).filter((s) => !s.startsWith('/_next/static/'))).toEqual(['/lang.js']);
    // The same framework files as a page with no client code at all, so none of them belongs to this page.
    expect(sources(html).sort()).toEqual(sources(site.read('delete-account.html')).sort());
    const inline = [...html.matchAll(/<script\b(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    for (const code of inline) expect(code).toMatch(/^(?:\(self\.__next_f=|self\.__next_f\.push\(|\(globalThis\["TURBOPACK"\])/);
  });

  it.each([
    ['done', 'It shows your payment once it is confirmed.', 'התשלום יופיע בה אחרי שיאושר.'],
    ['not-completed', 'check the payment there before you try again.', 'ובדקו שם את התשלום לפני ניסיון נוסף.'],
  ])('the page for the end of a hosted payment, /payment/%s (T-2095, TST-WAL-002), is static and bilingual, runs no script of its own, passes the audit, and nothing links to it or opens it in the app', (name, en, he) => {
    const file = `payment/${name}.html`;
    expect(site.files).toContain(file);
    const html = site.read(file);
    expect(html).toContain('<section lang="en" dir="ltr"');
    expect(html).toContain('<section lang="he" dir="rtl"');
    expect(html).toContain(en);
    expect(html).toContain(he);
    expect([...html.matchAll(/<meta name="referrer" content="([^"]*)"/g)].map((m) => m[1])).toEqual(['no-referrer']);
    expect(html).toContain('name="robots" content="noindex');
    expect(html).not.toMatch(/http-equiv="refresh"|<form\b/i);
    expect(auditHtml(html, file)).toEqual([]);
    // As for /auth/social: the shared language script, and the same framework files as a page with no client code.
    const sources = (page: string) => [...page.matchAll(/<script\b[^>]*\ssrc="([^"]*)"/g)].map((m) => m[1]!);
    expect(sources(html).filter((s) => !s.startsWith('/_next/static/'))).toEqual(['/lang.js']);
    expect(sources(html).sort()).toEqual(sources(site.read('delete-account.html')).sort());
    const inline = [...html.matchAll(/<script\b(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    for (const code of inline) expect(code).toMatch(/^(?:\(self\.__next_f=|self\.__next_f\.push\(|\(globalThis\["TURBOPACK"\])/);
    for (const f of pagesOf(site)) expect(internalPaths(site.read(f)), f).not.toContain(`/payment/${name}`);
    for (const f of ['apple-app-site-association', 'assetlinks.json']) expect(site.read(`.well-known/${f}`), f).not.toContain('/payment');
  });

  it('the join page (T-2079, TST-INS-031) is static and bilingual, not indexed, sends no referrer, passes the audit, and nothing links to it or opens it in the app', () => {
    expect(site.files).toContain('welcome.html');
    expect(site.files).toContain('welcome-logo.png');
    const html = site.read('welcome.html');
    expect(html).toContain('<section lang="en" dir="ltr"');
    expect(html).toContain('<section lang="he" dir="rtl"');
    expect(html).toContain('data-api="http://127.0.0.1'); // the build's API base
    expect(html).toContain('data-notice="partner-email-v1"');
    expect(html).toContain('name="robots" content="noindex');
    expect([...html.matchAll(/<meta name="referrer" content="([^"]*)"/g)].map((m) => m[1])).toEqual(['no-referrer']);
    expect(auditHtml(html, 'welcome.html')).toEqual([]);
    for (const f of pagesOf(site)) expect(internalPaths(site.read(f)), f).not.toContain('/welcome');
    for (const f of ['apple-app-site-association', 'assetlinks.json']) expect(site.read(`.well-known/${f}`), f).not.toContain('/welcome');
  });

  it('the delete-account page the store listing links is built, bilingual, and tells how to close the account in the app', () => {
    const html = site.read('delete-account.html');
    expect(html).toContain('<section lang="en" dir="ltr"');
    expect(html).toContain('<section lang="he" dir="rtl"');
    expect(html).toContain('Close account');
    expect(html).toContain('href="/support"');
    expect(html).toMatch(/href="mailto:support@zuzime\.com"/); // the same address constant as the support page
  });

  it('every address in the store listing on the product origin is a built route, and no link on any page is dangling', () => {
    const paths = webOriginPaths(LISTING, PRODUCT_ORIGIN);
    expect(paths).toEqual(expect.arrayContaining(['/', '/support', '/legal/privacy', '/delete-account']));
    expect(unresolvedPaths(paths, site.files)).toEqual([]);
    for (const f of pagesOf(site)) expect(unresolvedPaths(internalPaths(site.read(f)), site.files), f).toEqual([]);
  });

  it('loads nothing from a third party: no external script, style, font, frame or image, and no inline event handler', () => {
    const pages = pagesOf(site);
    expect(pages.length).toBeGreaterThanOrEqual(10);
    const offences = pages.flatMap((f) => auditHtml(site.read(f), f));
    const sheets = site.files.filter((f) => f.startsWith('_next/static/') && f.endsWith('.css'));
    expect(sheets.length).toBeGreaterThan(0);
    offences.push(...sheets.flatMap((f) => auditCss(site.read(f), f)));
    expect(offences).toEqual([]);
  });
});

describe('the phase 1 site: only terms and privacy are published (T-1697)', () => {
  let site: FixtureBuild;
  beforeAll(async () => {
    site = track(await buildFixture({ items: fixtureItems({ omit: OPTIONAL_DOC_KEYS }) }));
  }, 240_000);

  it('builds, with a page for terms and privacy and none for the five optional kinds', () => {
    expect(site.code, site.output).toBe(0);
    for (const f of ['index.html', 'support.html', 'r.html', 'legal.html', 'delete-account.html', 'legal/terms.html', 'legal/privacy.html']) expect(site.files, f).toContain(f);
    for (const k of OPTIONAL_DOC_KEYS) expect(site.files.filter((f) => f.startsWith(`legal/${k}`)), k).toEqual([]); // no page, and no leftover of one
    expect(site.files.filter((f) => f.startsWith('legal/') && f.endsWith('.html')).sort()).toEqual(['legal/privacy.html', 'legal/terms.html']);
  });

  it('the legal index lists the two published documents and nothing else', () => {
    const index = site.read('legal.html');
    const hrefs = [...index.matchAll(/href="(\/legal\/[^"?]+)/g)].map((m) => m[1]);
    expect([...new Set(hrefs)].sort()).toEqual(['/legal/privacy', '/legal/terms']);
    for (const k of OPTIONAL_DOC_KEYS) expect(index).not.toContain(`/legal/${k}`);
  });

  it('no page links to an omitted page, and every address the store listing gives on the product origin is a built route', () => {
    for (const f of pagesOf(site)) {
      const html = site.read(f);
      expect(unresolvedPaths(internalPaths(html), site.files), f).toEqual([]);
      for (const k of OPTIONAL_DOC_KEYS) expect(html, `${f} links /legal/${k}`).not.toContain(`/legal/${k}`);
    }
    expect(unresolvedPaths(webOriginPaths(LISTING, PRODUCT_ORIGIN), site.files)).toEqual([]);
  });
});

describe('the join page notice, JOIN_NOTICE (T-2099, TST-INS-031)', () => {
  const EMAIL_LINE = /email from our banking partner|מייל מהשותף הבנקאי/;

  it('account-funding-v1 builds a page with that version and no line about an email; unset builds the page with it', async () => {
    const [funding, unset] = [track(await buildFixture({ env: { JOIN_NOTICE: 'account-funding-v1' } })), track(await buildFixture())];
    expect(funding.code, funding.output).toBe(0);
    expect(unset.code, unset.output).toBe(0);
    const page = funding.read('welcome.html');
    expect([...page.matchAll(/<div class="notice" data-notice="([^"]*)"/g)].map((m) => m[1])).toEqual(['account-funding-v1', 'account-funding-v1']);
    expect(page).toContain('An organization funds the account');
    expect(page).toContain('ארגון מממן את החשבון');
    expect(page).not.toMatch(EMAIL_LINE);
    expect(page).not.toContain('partner-email-v1');
    expect(auditHtml(page, 'welcome.html')).toEqual([]);
    expect(unset.read('welcome.html')).toMatch(EMAIL_LINE);
    expect(unset.read('welcome.html')).not.toContain('account-funding-v1');
  }, 240_000);

  it('any other value stops the build, naming the key and not the value, and writes no page', async () => {
    const b = track(await buildFixture({ env: { JOIN_NOTICE: 'account-funding-v9' } }));
    expect(b.code).not.toBe(0);
    expect(b.output).toContain('JOIN_NOTICE must be partner-email-v1 or account-funding-v1');
    expect(b.output).not.toContain('account-funding-v9');
    expect(b.files.filter((f) => f.endsWith('.html'))).toEqual([]);
  }, 240_000);

  it('is part of the cache key of the build, and the deploy passes the variable of that name', () => {
    const turbo = JSON.parse(readFileSync(path.join(REPO, 'turbo.json'), 'utf8')) as { tasks: Record<string, { env?: string[] }> };
    expect(turbo.tasks['@zuz/web#build']?.env).toContain('JOIN_NOTICE');
    expect(readFileSync(path.join(REPO, '.github/workflows/deploy-web.yml'), 'utf8')).toMatch(/^ {6}JOIN_NOTICE: \$\{\{ vars\.JOIN_NOTICE \}\}$/m);
  });
});

describe('builds that must fail', () => {
  it.each(['terms', 'privacy'])('fails closed when the required kind %s has no published version, and writes no site', async (kind) => {
    const b = track(await buildFixture({ items: fixtureItems({ omit: [kind] }) }));
    expect(b.code).not.toBe(0);
    expect(b.output).toContain(`no published version for: ${kind}`);
    expect(b.files.filter((f) => f.endsWith('.html') && !f.includes('/'))).toEqual([]);
  }, 240_000);

  it('fails closed when the legal API cannot be fetched', async () => {
    const b = track(await buildFixture({ env: { LEGAL_API_URL: 'http://127.0.0.1:9/v1' } }));
    expect(b.code).not.toBe(0);
    expect(b.output).toContain('the legal API could not be reached');
  }, 240_000);

  it('a production build with the placeholders stops before rendering, naming the keys', async () => {
    const b = track(await buildFixture({ env: { WEB_ENV: 'production' }, stripeFile: 'blob' }));
    expect(b.code).not.toBe(0);
    expect(b.output).toContain('app id appleTeamId');
    expect(b.output).not.toContain('SUPPORT_EMAIL');
    expect(b.files.filter((f) => f.endsWith('.html'))).toEqual([]);
  }, 240_000);

  it('a production build does not ask for the Stripe file (T-1166), and a local build with it publishes the file as given', async () => {
    // Production here still stops, on the placeholders; the point is that the Stripe file is not among the problems.
    const missing = track(await buildFixture({ env: { WEB_ENV: 'production' } }));
    expect(missing.code).not.toBe(0);
    expect(missing.output).toContain('app id appleTeamId');
    expect(missing.output).not.toContain('STRIPE_APPLE_PAY_DOMAIN_FILE');
    const local = track(await buildFixture({ stripeFile: 'opaque-blob-from-stripe\n' }));
    expect(local.code, local.output).toBe(0);
    expect(local.read('.well-known/apple-developer-merchantid-domain-association')).toBe('opaque-blob-from-stripe\n');
  }, 240_000);
});
