// T-1692: the key a per-address rate limit counts under. An IPv4 address is its own key; an IPv6 address is its /64 (one subscriber's whole
// block, so rotating through the addresses of one network does not get a fresh count each time); an IPv4-mapped IPv6 address is the IPv4 one.
import { describe, expect, it } from 'vitest';
import { rateBucketOf } from './client-ip.ts';

describe('rateBucketOf (T-1692)', () => {
  it('an IPv4 address is its own bucket', () => {
    expect(rateBucketOf('203.0.113.7')).toBe('203.0.113.7');
    expect(rateBucketOf('203.0.113.8')).not.toBe(rateBucketOf('203.0.113.7'));
  });

  it('every IPv6 address of one /64 shares a bucket, however it is written', () => {
    const same = ['2001:db8:1:2::1', '2001:DB8:1:2:ffff:ffff:ffff:ffff', '2001:db8:1:2:0:0:0:5', '2001:0db8:0001:0002:abcd:ef01:2345:6789', '2001:db8:1:2::'];
    const buckets = new Set(same.map(rateBucketOf));
    expect([...buckets]).toHaveLength(1);
  });

  it('another /64, a different prefix length boundary and a different high part are other buckets', () => {
    const base = rateBucketOf('2001:db8:1:2::1');
    for (const other of ['2001:db8:1:3::1', '2001:db8:2:2::1', '2001:db9:1:2::1', '2002:db8:1:2::1', '2001:db8:1::1']) expect(rateBucketOf(other), other).not.toBe(base);
  });

  it('compression anywhere expands to the same /64', () => {
    expect(rateBucketOf('::1:2:3:4:5')).toBe(rateBucketOf('0:0:0:1:9:9:9:9'));
    expect(rateBucketOf('2001:db8::')).toBe(rateBucketOf('2001:db8:0:0:1:1:1:1'));
    expect(rateBucketOf('fe80::1')).toBe(rateBucketOf('fe80:0:0:0:2::'));
  });

  it('an IPv4-mapped IPv6 address counts as its IPv4 address, and an IPv6 key never equals an IPv4 one', () => {
    expect(rateBucketOf('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(rateBucketOf('::FFFF:203.0.113.7')).toBe('203.0.113.7');
    expect(rateBucketOf('2001:db8:1:2::1')).toMatch(/^v6:/);
    expect(rateBucketOf('2001:db8:1:2::1')).not.toBe('203.0.113.7');
  });

  it('a value that is not an address is its own bucket, unchanged', () => {
    expect(rateBucketOf('not-an-ip')).toBe('not-an-ip');
  });
});
