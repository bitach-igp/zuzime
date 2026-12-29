// T-1803 (REQ-INS-002, REQ-INS-020, REQ-INS-030) and T-2075 (REQ-INS-031): the links a message carries are built from the configured member app and console
// origins, one builder per link. In production an origin that is not a bare https origin refuses; elsewhere the example hosts stand in.
import { DomainError } from '@zuz/domain';
import { describe, expect, it } from 'vitest';
import { isHttpsOrigin, unsetWebOrigins, webLinks } from './web-links.ts';

const APP = 'https://app.example.com';
const CONSOLE = 'https://console.example.com';
const NOT_BARE = ['', 'http://app.example.com', 'https://app.example.com/x', 'https://app.example.com//', 'https://app.example.com?x=1', 'https://app.example.com/?', 'https://app.example.com/#', 'https://u:p@app.example.com', 'https://*.example.com', 'app.example.com', ' https://app.example.com', 'https://app.example.com:443', 'https://APP.example.com', 'https://\u00e4pp.example.com'];

const refusal = (fn: () => unknown): DomainError => {
  try {
    fn();
  } catch (e) {
    if (e instanceof DomainError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
};

describe('web links (T-1803)', () => {
  it.each([true, false])('each link is its own path on its own origin, with or without a trailing slash (production: %s)', (production) => {
    for (const slash of ['', '/']) {
      const l = webLinks({ memberApp: `${APP}${slash}`, console: `${CONSOLE}${slash}`, production });
      expect([l.studentInvite('tok_1-A'), l.funderJoin('tok_1-A'), l.funderLink('tok_1-A'), l.staffInvite('tok_1-A')]).toEqual([
        'https://app.example.com/invite?token=tok_1-A',
        'https://app.example.com/join?token=tok_1-A',
        'https://app.example.com/link?token=tok_1-A',
        'https://console.example.com/staff-invite?token=tok_1-A',
      ]);
    }
  });

  it('the token is encoded, so it stays one query value', () => {
    const l = webLinks({ memberApp: APP, console: CONSOLE, production: true });
    for (const link of [l.studentInvite, l.funderJoin, l.funderLink, l.staffInvite]) {
      const url = link('a&b=c#d e/+');
      expect(url.endsWith('?token=a%26b%3Dc%23d%20e%2F%2B')).toBe(true);
      expect([...new URL(url).searchParams]).toEqual([['token', 'a&b=c#d e/+']]);
    }
  });

  it('the join page link has its token in the fragment and none in the query (T-2075, TST-INS-031)', () => {
    for (const slash of ['', '/']) expect(webLinks({ memberApp: `${APP}${slash}`, production: true }).joinPage('tok_1-A')).toBe('https://app.example.com/welcome#tok_1-A');
    const url = new URL(webLinks({ memberApp: APP, production: true }).joinPage('a&b=c#d?e/+'));
    expect([url.origin, url.pathname, url.search, url.hash]).toEqual([APP, '/welcome', '', '#a%26b%3Dc%23d%3Fe%2F%2B']);
    expect(webLinks({ production: false }).joinPage('t')).toBe('https://app.zuz.example/welcome#t');
    for (const bad of [undefined, ...NOT_BARE]) expect(refusal(() => webLinks({ memberApp: bad, console: CONSOLE, production: true }).joinPage('t')).code, String(bad)).toBe('PROVIDER_UNAVAILABLE');
  });

  it('in production an origin that is unset or not a bare https origin refuses its own links and no others', () => {
    for (const bad of [undefined, ...NOT_BARE]) {
      const noApp = webLinks({ memberApp: bad, console: CONSOLE, production: true });
      for (const fn of [() => noApp.studentInvite('t'), () => noApp.funderJoin('t'), () => noApp.funderLink('t'), () => noApp.requireMemberApp()]) expect(refusal(fn).code, String(bad)).toBe('PROVIDER_UNAVAILABLE');
      expect(() => noApp.requireConsole()).not.toThrow();
      expect(noApp.staffInvite('t')).toBe(`${CONSOLE}/staff-invite?token=t`);

      const noConsole = webLinks({ memberApp: APP, console: bad, production: true });
      for (const fn of [() => noConsole.staffInvite('t'), () => noConsole.requireConsole()]) expect(refusal(fn).code, String(bad)).toBe('PROVIDER_UNAVAILABLE');
      expect(() => noConsole.requireMemberApp()).not.toThrow();
      expect(noConsole.studentInvite('t')).toBe(`${APP}/invite?token=t`);
    }
  });

  it('the refusal names no configuration key and no value', () => {
    const l = webLinks({ memberApp: 'https://app.example.com/path', console: undefined, production: true });
    for (const fn of [() => l.requireMemberApp(), () => l.requireConsole()]) expect(refusal(fn).message).not.toMatch(/MEMBER_APP_URL|CONSOLE_WEB_ORIGIN|origin|https?:|example/i);
  });

  it('outside production the example hosts are the default, and a local address is used as given', () => {
    const none = webLinks({ production: false });
    expect([none.studentInvite('t'), none.funderJoin('t'), none.funderLink('t'), none.staffInvite('t')]).toEqual(['https://app.zuz.example/invite?token=t', 'https://app.zuz.example/join?token=t', 'https://app.zuz.example/link?token=t', 'https://console.zuz.example/staff-invite?token=t']);
    expect(() => (none.requireMemberApp(), none.requireConsole())).not.toThrow();
    expect(webLinks({ memberApp: 'http://localhost:8081/', production: false }).studentInvite('t')).toBe('http://localhost:8081/invite?token=t');
  });

  it('isHttpsOrigin takes a bare https origin only', () => {
    for (const good of [APP, 'https://app.example.com:8443']) expect(isHttpsOrigin(good), good).toBe(true);
    for (const bad of [...NOT_BARE, `${APP}/`]) expect(isHttpsOrigin(bad), bad).toBe(false);
  });

  it('unsetWebOrigins names the key of each origin production would refuse, never a value', () => {
    expect(unsetWebOrigins({})).toEqual(['MEMBER_APP_URL', 'CONSOLE_WEB_ORIGIN']);
    expect(unsetWebOrigins({ memberApp: `${APP}/`, console: CONSOLE })).toEqual([]);
    expect(unsetWebOrigins({ memberApp: `${APP}/x`, console: CONSOLE })).toEqual(['MEMBER_APP_URL']);
    expect(unsetWebOrigins({ memberApp: APP })).toEqual(['CONSOLE_WEB_ORIGIN']);
  });
});
