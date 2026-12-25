// Deep links and universal links (T-1256). Everything the system hands the app (the `zuz` scheme, https links on the link host)
// passes through `systemPathFor`, which answers a path from a short allowlist or `/` (home, where the guard decides).
// Never an arbitrary route; never a token in a route for a request link; nothing is logged, because a URL carries tokens.

/** The one host in `applinks` and the Android intent filter. The same for every build. */
export const LINK_HOST = 'zuzime.com';

/** Where the sign-in browser ends (T-1919). `BrowserSignIn` gets it from the browser module; as a link to the app it opens nothing. */
export const SOCIAL_RETURN_ADDRESS = 'zuz://auth/social';

/** The same return as an https path on the link host (T-2128): one of `APP_LINK_PATHS`, and as a link it opens nothing too. */
const SOCIAL_RETURN_PATH = '/auth/social';

export interface AppLinkPath {
  readonly kind: 'exact' | 'prefix';
  readonly path: string;
}

/**
 * The https paths the app claims (T-1270): the Android intent filter (`exact` is `path`, `prefix` is `pathPrefix`) and the iOS `applinks`
 * components both mirror it, and `systemPathFor` answers only these. A bare `/r` prefix would also claim `/rx` and `/register`.
 */
export const APP_LINK_PATHS: readonly AppLinkPath[] = Object.freeze(
  [
    { kind: 'exact', path: '/r' },
    { kind: 'prefix', path: '/r/' },
    { kind: 'exact', path: '/invite' },
    { kind: 'exact', path: '/join' },
    { kind: 'exact', path: '/link' },
    { kind: 'prefix', path: '/connect/' },
    { kind: 'exact', path: '/auth/social' },
  ].map((e) => Object.freeze(e) as AppLinkPath),
);

function isAppLinkPath(pathname: string): boolean {
  return APP_LINK_PATHS.some((e) => (e.kind === 'exact' ? pathname === e.path : pathname.startsWith(e.path)));
}

const MAX_URL_LENGTH = 2048;
const HOME = '/';

export interface LinkOptions {
  readonly linkHost: string;
}

/** `/invite`, `/join` and `/link` take one parameter: the token. expo-router groups such as `(auth)` are not part of a URL. */
const TOKEN_ROUTES: ReadonlySet<string> = new Set(['invite', 'join', 'link']);

function routeFor(segments: readonly string[], search: URLSearchParams): string {
  const [first, second, ...rest] = segments;
  if (first === undefined) return HOME;
  if (TOKEN_ROUTES.has(first) && second === undefined) {
    const token = search.get('token');
    return token ? `/${first}?token=${encodeURIComponent(token)}` : `/${first}`;
  }
  if (first === 'connect' && second && rest.length === 0) {
    // The id must decode (a malformed escape throws, caught by the caller), and goes back out encoded.
    return `/connect/${encodeURIComponent(decodeURIComponent(second))}`;
  }
  return HOME;
}

/**
 * The expo-router path for a system URL, or `''` for the return address of a browser sign-in, in its `zuz` or https form: the system can hand
 * it to the app as a link too, and it moves nothing, whether or not a flow is open. Request links
 * (`https://<host>/r#<token>`) answer `/`: the token lives in the fragment, the request-link holder (T-1136) reads the full URL from `Linking`, and no route or query string ever carries it.
 */
export function systemPathFor(url: string, { linkHost }: LinkOptions): string {
  try {
    if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL_LENGTH) return HOME;
    const u = new URL(url);
    if (u.username !== '' || u.password !== '' || u.port !== '') return HOME;
    if (u.protocol === 'zuz:') {
      // zuz://invite?token=… : the first piece is parsed as the host, the rest as the path.
      if (u.hostname === '') return HOME;
      if (`${u.protocol}//${u.hostname}${u.pathname}` === SOCIAL_RETURN_ADDRESS) return '';
      const rest = u.pathname === '' ? [] : u.pathname.split('/').slice(1);
      return routeFor([u.hostname, ...rest], u.searchParams);
    }
    if (u.protocol === 'https:' && u.hostname === linkHost) {
      if (!isAppLinkPath(u.pathname)) return HOME;
      if (u.pathname === SOCIAL_RETURN_PATH) return '';
      if (u.pathname === '/r' || u.pathname.startsWith('/r/')) return HOME;
      return routeFor(u.pathname.split('/').slice(1), u.searchParams);
    }
    return HOME;
  } catch {
    return HOME;
  }
}
