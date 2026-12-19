import { describe, expect, it } from 'vitest';
import { auditCss, auditHtml, builtFileFor, internalPaths, unresolvedPaths, webOriginPaths } from './static-audit.ts';

describe('static output audit (T-0048)', () => {
  it('accepts same-origin scripts, styles and links, and plain links to other sites', () => {
    const html = '<link rel="stylesheet" href="/_next/static/a.css"/><script src="/lang.js"></script><script>inline()</script><a href="https://example.test/x">x</a><a href="mailto:a@b.test">m</a>';
    expect(auditHtml(html, 'p.html')).toEqual([]);
  });

  it('catches third-party scripts, styles, fonts, preloads, frames and images', () => {
    const html =
      '<script src="https://cdn.test/a.js"></script><script async src=//cdn.test/b.js></script>' +
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css"><link rel="preload" as="font" href="http://x.test/f.woff2">' +
      '<iframe src="https://www.youtube.com/embed/x"></iframe><img src="https://pixel.test/p.gif"><form action="https://x.test/post"></form>';
    expect(auditHtml(html, 'p.html')).toHaveLength(7);
  });

  it('catches inline event handlers, but not the word in text', () => {
    expect(auditHtml('<a href="/" onclick="x()">a</a><body onload=y()>', 'p.html')).toHaveLength(2);
    expect(auditHtml('<p>press onclick=nothing</p><div data-once="1"></div>', 'p.html')).toEqual([]);
  });

  it('catches off-origin CSS url() and @import, including in a <style> block', () => {
    expect(auditCss('a{background:url(https://t.test/p.png)}@import "https://t.test/a.css";@import url(//t.test/b.css);', 'a.css')).toHaveLength(3);
    expect(auditCss('a{background:url(/img/p.png)}@font-face{src:url("/f.woff2")}', 'a.css')).toEqual([]);
    expect(auditHtml('<style>@import url(https://t.test/a.css)</style>', 'p.html')).toHaveLength(1);
  });
});

describe('links that must resolve to a built route (T-1697)', () => {
  const listing = {
    en: { description: 'See https://elsewhere.test/page and https://zuzime.com/not-a-field-we-read-as-prose?x=1 too.' },
    supportUrl: 'https://zuzime.com/support',
    privacyUrl: 'https://zuzime.com/legal/privacy?lang=en#top',
    marketingUrl: 'https://zuzime.com',
    category: 'Finance',
    accountDeletion: { en: 'In the app.', webUrl: 'https://zuzime.com/delete-account' },
    other: ['https://other.test/x', 'http://zuzime.com/insecure', 'https://app.zuzime.com/sub'],
  };

  it('collects the path of every string value that is a URL on the product origin, and only those', () => {
    expect(webOriginPaths(listing, 'https://zuzime.com').sort()).toEqual(['/', '/delete-account', '/legal/privacy', '/support']);
    expect(webOriginPaths({}, 'https://zuzime.com')).toEqual([]);
  });

  it('maps a path to the file the static export writes', () => {
    expect(builtFileFor('/')).toBe('index.html');
    expect(builtFileFor('/support')).toBe('support.html');
    expect(builtFileFor('/legal/terms')).toBe('legal/terms.html');
    expect(builtFileFor('/delete-account/')).toBe('delete-account.html');
  });

  it('reports a path whose file is not in the output', () => {
    const files = ['index.html', 'support.html', 'legal.html', 'legal/terms.html', 'legal/privacy.html', 'lang.js'];
    expect(unresolvedPaths(['/', '/support', '/legal', '/legal/privacy'], files)).toEqual([]);
    expect(unresolvedPaths(['/delete-account', '/legal/esim', '/support'], files)).toEqual(['/delete-account', '/legal/esim']);
    expect(unresolvedPaths(['/lang.js'], files)).toEqual([]); // a path that is a file as written resolves too
  });

  it('reads the same-origin anchors of a page and ignores the query, the hash, other schemes and other sites', () => {
    const html =
      '<a href="/">a</a><a href="/legal/terms?lang=he">b</a><a href="?lang=en">c</a><a href="#content">d</a><a href="mailto:a@b.test">e</a>' +
      '<a href="https://x.test/legal/esim">f</a><a href="//cdn.test/z">g</a><a class="x" href=\'/support#top\'>h</a><link rel="stylesheet" href="/_next/a.css"/>';
    expect(internalPaths(html).sort()).toEqual(['/', '/legal/terms', '/support']);
  });
});
