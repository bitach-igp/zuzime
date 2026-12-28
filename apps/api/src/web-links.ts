// The links a message carries (T-1803, REQ-INS-002, REQ-INS-020, REQ-INS-030): one builder per link, each on the origin of the site that
// opens it. The member app serves /invite, /join and /link (apps/mobile), the console serves /staff-invite (apps/console); each reads the
// token from the query. The page /welcome on the member app's origin (T-2075, REQ-INS-031) reads it from the fragment, which a browser
// does not send. In production an origin that is unset or not a bare https origin refuses its own links with PROVIDER_UNAVAILABLE:
// a sender calls `requireMemberApp` or `requireConsole` before it writes a row, takes a rate slot, mints a token or sends anything.
// Elsewhere the example hosts stand in, so a test or a local run needs no configuration.
import { DomainError } from '@zuz/domain';

/** The configured origins, as `AppOptions.webOrigins` carries them: MEMBER_APP_URL and CONSOLE_WEB_ORIGIN. */
export interface WebOrigins {
  memberApp?: string | undefined;
  console?: string | undefined;
}

export interface WebLinks {
  /** Throws PROVIDER_UNAVAILABLE when member app links cannot be built. */
  requireMemberApp(): void;
  /** The same for console links. */
  requireConsole(): void;
  studentInvite(token: string): string;
  funderJoin(token: string): string;
  funderLink(token: string): string;
  staffInvite(token: string): string;
  /** The join page, with its token in the fragment. */
  joinPage(token: string): string;
}

const EXAMPLE = { memberApp: 'https://app.zuz.example', console: 'https://console.zuz.example' } as const;

/** Exactly `https://<host>[:port]`, spelled as a browser sends it in `Origin`: no path, trailing slash, query, credentials or wildcard. */
export const isHttpsOrigin = (v: string): boolean => {
  if (!URL.canParse(v) || v.includes('*')) return false;
  const u = new URL(v);
  return u.protocol === 'https:' && u.origin === v;
};

const withoutSlash = (v: string): string => v.replace(/\/$/, '');
const usable = (v: string | undefined): v is string => v !== undefined && isHttpsOrigin(withoutSlash(v));

/** The configuration key of each origin production cannot use, for the boot log: names only. */
export const unsetWebOrigins = (o: WebOrigins): string[] => [...(usable(o.memberApp) ? [] : ['MEMBER_APP_URL']), ...(usable(o.console) ? [] : ['CONSOLE_WEB_ORIGIN'])];

export function webLinks(o: WebOrigins & { production: boolean }): WebLinks {
  const origin = (site: keyof typeof EXAMPLE): string => {
    const v = o[site];
    if (!o.production) return withoutSlash(v ?? EXAMPLE[site]);
    if (!usable(v)) throw new DomainError('PROVIDER_UNAVAILABLE', 'This message cannot be sent right now; try again later');
    return withoutSlash(v);
  };
  const link = (site: keyof typeof EXAMPLE, path: string) => (token: string) => `${origin(site)}${path}?token=${encodeURIComponent(token)}`;
  return {
    requireMemberApp: () => void origin('memberApp'),
    requireConsole: () => void origin('console'),
    studentInvite: link('memberApp', '/invite'),
    funderJoin: link('memberApp', '/join'),
    funderLink: link('memberApp', '/link'),
    staffInvite: link('console', '/staff-invite'),
    joinPage: (token) => `${origin('memberApp')}/welcome#${encodeURIComponent(token)}`,
  };
}
