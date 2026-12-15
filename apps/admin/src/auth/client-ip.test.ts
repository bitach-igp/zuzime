// TST-AUTH-009 (c) (T-1499): the browser's address is the last x-forwarded-for entry, the one the admin's own ALB appended.
import { describe, expect, it } from 'vitest';
import { browserIpFrom } from './client-ip.ts';

const headers = (h: Record<string, string>) => ({ get: (n: string) => h[n.toLowerCase()] ?? null });
const xff = (value: string) => browserIpFrom(headers({ 'x-forwarded-for': value }));

describe('browserIpFrom (TST-AUTH-009 c)', () => {
  it('takes the last entry: a spoofed first hop never wins', () => {
    expect(xff('6.6.6.6, 203.0.113.7')).toBe('203.0.113.7');
    expect(xff('10.8.3.4, 6.6.6.6, 203.0.113.7')).toBe('203.0.113.7');
    expect(xff('203.0.113.7, 6.6.6.6')).toBe('6.6.6.6');
  });

  it('a single entry answers itself, trimmed', () => {
    expect(xff('203.0.113.7')).toBe('203.0.113.7');
    expect(xff('  203.0.113.7  ')).toBe('203.0.113.7');
  });

  it('IPv6 addresses are accepted', () => {
    expect(xff('6.6.6.6, 2001:db8::7')).toBe('2001:db8::7');
    expect(xff('fd00:1234::1')).toBe('fd00:1234::1');
    expect(xff('::1')).toBe('::1');
  });

  it('garbage, an empty header or a non-address last entry answers undefined', () => {
    for (const bad of ['', '   ', 'not-an-ip', '999.1.1.1', '1.2.3', '203.0.113.7:8080', '203.0.113.0/24', '[2001:db8::1]', 'fe80::1%eth0', '6.6.6.6, ', '203.0.113.7, garbage', '1.2.3.4 5.6.7.8']) {
      expect(xff(bad), JSON.stringify(bad)).toBeUndefined();
    }
    expect(browserIpFrom(headers({}))).toBeUndefined();
  });

  it('x-real-ip is never read', () => {
    expect(browserIpFrom(headers({ 'x-real-ip': '203.0.113.7' }))).toBeUndefined();
    expect(browserIpFrom(headers({ 'x-real-ip': '6.6.6.6', 'x-forwarded-for': '203.0.113.7' }))).toBe('203.0.113.7');
    expect(browserIpFrom(headers({ 'x-real-ip': '6.6.6.6', 'x-forwarded-for': 'garbage' }))).toBeUndefined();
  });
});
