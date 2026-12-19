// Audits the static output (T-0048): the site loads nothing from a third party. Pure text checks over the HTML and CSS the build wrote;
// the tests run them on a fixture build. Allowed: same-origin references (`/x`, `x`, `?lang=`, `#id`), `mailto:`, and plain `<a>` links
// to other sites (a link is not a load). Refused: a script, stylesheet, font, image, frame, preload or CSS `url()` that points off
// origin, and any inline event-handler attribute (`onclick=` and kin).
const EXTERNAL = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i; // http://, https://, //host
const SCHEME_NOT_LOCAL = /^(?:https?|ftp|ws|wss):/i;

const isExternal = (url: string) => EXTERNAL.test(url.trim()) || SCHEME_NOT_LOCAL.test(url.trim());

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

/** Returns one message per offence; empty means clean. */
export function auditHtml(html: string, file: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<([a-z][a-z0-9-]*)\b([^>]*)>/gi)) {
    const name = (m[1] ?? '').toLowerCase();
    const tag = `<${name}${m[2] ?? ''}>`;
    for (const h of tag.matchAll(/\s(on[a-z]+)\s*=/gi)) out.push(`${file}: inline event handler ${h[1]} on <${name}>`);
    if (name === 'script') {
      const src = attr(tag, 'src');
      if (src !== undefined && isExternal(src)) out.push(`${file}: external script ${src}`);
    } else if (name === 'link') {
      const href = attr(tag, 'href');
      if (href !== undefined && isExternal(href)) out.push(`${file}: external <link> ${href}`);
    } else if (['img', 'iframe', 'embed', 'object', 'source', 'video', 'audio', 'track', 'frame'].includes(name)) {
      const src = attr(tag, 'src') ?? attr(tag, 'data');
      if (src !== undefined && isExternal(src)) out.push(`${file}: external <${name}> ${src}`);
    } else if (name === 'form') {
      const action = attr(tag, 'action');
      if (action !== undefined && isExternal(action)) out.push(`${file}: form posts off origin ${action}`);
    }
  }
  for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) out.push(...auditCss(m[1] ?? '', `${file} <style>`));
  return out;
}

export function auditCss(css: string, file: string): string[] {
  const out: string[] = [];
  for (const m of css.matchAll(/url\(\s*['"]?([^'")\s]+)/gi)) {
    const u = m[1] ?? '';
    if (isExternal(u)) out.push(`${file}: external url() ${u}`);
  }
  // `@import url(...)` is caught by the url() pass above; this is the quoted form.
  for (const m of css.matchAll(/@import\s+['"]([^'"]+)/gi)) {
    const u = m[1] ?? '';
    if (isExternal(u)) out.push(`${file}: external @import ${u}`);
  }
  return out;
}

// Links that must resolve (T-1697). A static export writes `/x` as `x.html`; these helpers say whether an address a page, the store listing
// or the app gives is a file of the build, so a link never points at a page that was left out.

/** The file the static export writes for a path: `/` is `index.html`, `/legal/terms` is `legal/terms.html`. */
export function builtFileFor(urlPath: string): string {
  const trimmed = urlPath.replace(/^\/+/, '').replace(/\/+$/, '');
  return trimmed === '' ? 'index.html' : `${trimmed}.html`;
}

/** The paths (in the order given, without a repeat) that have no file in `files`; a path that is a file as written (`/lang.js`) resolves too. */
export function unresolvedPaths(paths: readonly string[], files: readonly string[]): string[] {
  const have = new Set(files);
  return [...new Set(paths)].filter((p) => !have.has(builtFileFor(p)) && !have.has(p.replace(/^\/+/, '')));
}

/** The same-origin paths of the `<a href>` links of a page (`/x`), without the query or the hash; `?lang=`, `#id`, other schemes and other sites are not paths of this site. */
export function internalPaths(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<a\b([^>]*)>/gi)) {
    const href = attr(`<a${m[1] ?? ''}>`, 'href')?.trim();
    if (href === undefined || !href.startsWith('/') || href.startsWith('//')) continue;
    out.add(href.replace(/[?#].*$/, ''));
  }
  return [...out];
}

/** The path of every string value in `value` that is, as a whole, an https URL on `origin` (the store listing's addresses); prose that mentions a URL is not one. */
export function webOriginPaths(value: unknown, origin: string): string[] {
  const out = new Set<string>();
  const walkValue = (v: unknown): void => {
    if (typeof v === 'string') {
      if (/\s/.test(v)) return;
      try {
        const url = new URL(v);
        if (url.protocol === 'https:' && url.origin === origin) out.add(url.pathname);
      } catch {
        // not a URL
      }
    } else if (Array.isArray(v)) v.forEach(walkValue);
    else if (typeof v === 'object' && v !== null) Object.values(v).forEach(walkValue);
  };
  walkValue(value);
  return [...out];
}
