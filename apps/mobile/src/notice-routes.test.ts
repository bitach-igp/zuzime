// T-1855 (REQ-NOT-001): a tapped notice opens a screen from a fixed map of the app's own routes. Only the template name is read from the
// push data, and the map answers for every template that goes out as a push.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sends } from '../../api/src/notify/copy-scan.ts';
import { NOTICE_HOME_HREF, NOTICE_ROUTES, NOTICE_WAIT_MS, noticeStillWaits, routeForNotice } from './notice-routes.ts';

const app = fileURLToPath(new URL('../app', import.meta.url));

describe('the template of a notice picks the screen (T-1855)', () => {
  it('every push template of the API and the worker has a route', () => {
    const { sent, unread } = sends();
    const pushed = [...new Set(sent.filter((s) => s.channel === 'push').map((s) => s.template))].sort();
    expect(unread).toEqual([]);
    expect(pushed.length).toBeGreaterThanOrEqual(20);
    expect(pushed.filter((t) => !Object.hasOwn(NOTICE_ROUTES, t))).toEqual([]);
  }, 60_000);

  it.each([
    ['wallet.load.released', '/wallet'],
    ['wallet.load.returned', '/wallet'],
    ['wallet.load.failed', '/wallet'],
    ['money.payout_failed', '/wallet'],
    ['money.payout_checking', '/wallet'],
    // The per-diem screen needs an enrolment, which a notice does not carry: Home lists them.
    ['wallet.perdiem.debit', NOTICE_HOME_HREF],
    ['wallet.perdiem.credit', NOTICE_HOME_HREF],
    ['esim.low_data', '/club/esim/mine'],
    ['esim.expiring', '/club/esim/mine'],
    ['security.new_device_sign_in', '/settings/passkeys'],
    ['security.account_recovered', '/settings/passkeys'],
    ['security.passkey_added', '/settings/passkeys'],
    ['security.passkey_removed', '/settings/passkeys'],
    ['security.sign_in_method_added', '/settings/sign-in-methods'],
    ['security.sign_in_method_removed', '/settings/sign-in-methods'],
    ['billing.paused', '/funder/billing'],
    ['billing.resumed', '/funder/billing'],
    ['billing.payment_failed', '/funder/billing'],
    ['billing.term_complete', '/funder/billing'],
    ['agent.intent', '/settings/assistants/proposal'],
  ])('%s opens %s', (template, route) => {
    expect(routeForNotice({ template })).toBe(route);
  });

  it('an unknown template opens Home', () => {
    for (const data of [{ template: 'money.unknown' }, { template: '' }, { template: 'ESIM.LOW_DATA' }, { template: ' esim.low_data' }, {}, undefined, null, 'esim.low_data', 7, ['esim.low_data']]) {
      expect(routeForNotice(data), JSON.stringify(data) ?? 'undefined').toBe(NOTICE_HOME_HREF);
    }
    for (const template of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) expect(routeForNotice({ template }), template).toBe(NOTICE_HOME_HREF);
    // Only the data's own template is read.
    expect(routeForNotice(Object.create({ template: 'esim.low_data' }))).toBe(NOTICE_HOME_HREF);
  });

  it('a path, a URL or an object in the data is never used', () => {
    for (const template of ['/settings/close', '/pay/confirm?to=x', 'zuz://invite?token=x', 'https://example.invalid/', { route: '/pay' }, ['billing.paused'], 7, true]) {
      expect(routeForNotice({ template }), JSON.stringify(template)).toBe(NOTICE_HOME_HREF);
    }
    const extra = { url: '/settings/close', route: '/pay', href: '/pay', path: '/card', params: { id: 'x' }, id: 'x' };
    expect(routeForNotice(extra)).toBe(NOTICE_HOME_HREF);
    expect(routeForNotice({ ...extra, template: 'esim.low_data' })).toBe('/club/esim/mine');
  });

  it('every route in the map resolves to a file', () => {
    const routes = [...new Set([...Object.values(NOTICE_ROUTES), NOTICE_HOME_HREF])];
    for (const route of routes) {
      // A fixed path of the app: no query, no parameter, no scheme.
      expect(route).toMatch(/^(\/(\([a-z]+\)|[a-z-]+))+$/);
      expect([`${app}${route}.tsx`, `${app}${route}/index.tsx`].some((f) => existsSync(f)), route).toBe(true);
    }
  });

  it('a route waits 10 minutes, and for the member it was tapped for', () => {
    const waiting = { route: '/wallet', at: 1_000, member: 'a' };
    expect(NOTICE_WAIT_MS).toBe(600_000);
    expect(noticeStillWaits(waiting, 'a', 1_000 + NOTICE_WAIT_MS)).toBe(true);
    expect(noticeStillWaits(waiting, 'a', 1_001 + NOTICE_WAIT_MS)).toBe(false);
    expect(noticeStillWaits(waiting, 'b', 1_000)).toBe(false);
    expect(noticeStillWaits(waiting, undefined, 1_000)).toBe(false);
    expect(noticeStillWaits({ ...waiting, member: undefined }, 'b', 1_000)).toBe(true);
  });
});
