import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { isPublicAddress } from './public-address.ts';

const classify = (list: string[]) => list.map((a) => [a, isPublicAddress(a)]);
const expectAll = (list: string[], value: boolean) => expect(classify(list)).toEqual(list.map((a) => [a, value]));
const F = 'ffff:ffff:ffff:ffff:ffff:ffff';

/** [first, last, one before, one after]; null where the neighbour is refused too or does not exist. */
type Range = [string, string, string | null, string | null];

const V4: Range[] = [
  ['0.0.0.0', '0.255.255.255', null, '1.0.0.0'],
  ['10.0.0.0', '10.255.255.255', '9.255.255.255', '11.0.0.0'],
  ['100.64.0.0', '100.127.255.255', '100.63.255.255', '100.128.0.0'],
  ['127.0.0.0', '127.255.255.255', '126.255.255.255', '128.0.0.0'],
  ['169.254.0.0', '169.254.255.255', '169.253.255.255', '169.255.0.0'],
  ['172.16.0.0', '172.31.255.255', '172.15.255.255', '172.32.0.0'],
  ['192.0.0.0', '192.0.0.255', '191.255.255.255', '192.0.1.0'],
  ['192.0.2.0', '192.0.2.255', '192.0.1.255', '192.0.3.0'],
  ['192.31.196.0', '192.31.196.255', '192.31.195.255', '192.31.197.0'],
  ['192.52.193.0', '192.52.193.255', '192.52.192.255', '192.52.194.0'],
  ['192.88.99.0', '192.88.99.255', '192.88.98.255', '192.88.100.0'],
  ['192.168.0.0', '192.168.255.255', '192.167.255.255', '192.169.0.0'],
  ['192.175.48.0', '192.175.48.255', '192.175.47.255', '192.175.49.0'],
  ['198.18.0.0', '198.19.255.255', '198.17.255.255', '198.20.0.0'],
  ['198.51.100.0', '198.51.100.255', '198.51.99.255', '198.51.101.0'],
  ['203.0.113.0', '203.0.113.255', '203.0.112.255', '203.0.114.0'],
  ['224.0.0.0', '239.255.255.255', '223.255.255.255', null],
  ['240.0.0.0', '255.255.255.255', null, null],
];

const V6: Range[] = [
  // below and above global unicast
  ['::', `1fff:ffff:${F}`, null, '2000::'],
  ['4000::', `ffff:ffff:${F}`, `3fff:ffff:${F}`, null],
  // IETF protocol assignments (Teredo is at its start), documentation, AS112
  ['2001::', `2001:1ff:${F}`, `2000:ffff:${F}`, '2001:200::'],
  ['2001:db8::', `2001:db8:${F}`, `2001:db7:${F}`, '2001:db9::'],
  ['2620:4f:8000::', '2620:4f:8000:ffff:ffff:ffff:ffff:ffff', '2620:4f:7fff:ffff:ffff:ffff:ffff:ffff', '2620:4f:8001::'],
  ['3fff::', `3fff:fff:${F}`, `3ffe:ffff:${F}`, '3fff:1000::'],
  // 6to4, at the two ends of what it can carry
  ['2002::', `2002:ffff:${F}`, `2001:ffff:${F}`, '2003::'],
];

describe('isPublicAddress (REQ-NOT-002, REQ-AGT-003)', () => {
  it.each([...V4, ...V6])('refuses %s to %s and accepts the neighbours', (first, last, before, after) => {
    expectAll([first, last], false);
    expectAll([before, after].filter((a): a is string => a !== null), true);
  });

  it('refuses the named ranges outside global unicast', () => {
    expectAll(['::1', '64:ff9b:1::1', '100::1', '5f00::1', 'fc00::1', 'fd00::1', 'fe80::1', 'fec0::1', 'ff02::1', '::ffff:0:5db8:d822'], false);
  });

  it('accepts ordinary global addresses, in upper case and with compressed zeros', () => {
    expectAll(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946', '2606:2800:220:1:248:1893:25C8:1946', '2606:2800::1', '2606:2800:0:0:0:0:0:1'], true);
  });

  it('judges a mapped, compatible, NAT64, 6to4 or Teredo form by the IPv4 address it carries', () => {
    expectAll(['::ffff:93.184.216.34', '::ffff:5db8:d822', '::FFFF:5DB8:D822', '0:0:0:0:0:ffff:5db8:d822', '::93.184.216.34', '::5db8:d822', '64:ff9b::93.184.216.34', '64:ff9b::5db8:d822', '2002:5db8:d822::', '2001:0:5db8:d822::a247:27dd'], true);
    expectAll(['::ffff:10.0.0.1', '::ffff:a00:1', '::FFFF:A9FE:A9FE', '::10.0.0.1', '::a00:1', '64:ff9b::10.0.0.1', '64:ff9b::a9fe:a9fe', '2002:a00:1::', '2002:a00:1::93.184.216.34'], false);
    // Teredo: the server address, then the inverted client address
    expectAll(['2001:0:a00:1::a247:27dd', '2001:0:5db8:d822::f5ff:fffe'], false);
  });

  it('treats text that is not an address as not public, and any zone id', () => {
    expectAll([
      '', 'example.com', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '1.2.3.4 ', ' 1.2.3.4', '0x7f.0.0.1', '93.184.216.34%1',
      '[2606:2800::1]', '2606::2800::1', 'g606::1', '12345::', ':2606::1', '2606:::1', '2606:2800:220:1:248:1893:25c8',
      '1:2:3:4:5:6:7:8:9', '2606:2800:1:2:3:4:5::6', '2606:2800::1%eth0', 'fe80::1%eth0', '::ffff:93.184.216.34%1', '2606:2800::93.184.216', '93.184.216.34::',
    ], false);
  });

  it('an IPv4 address and its mapped forms always agree (property)', () => {
    const octet = fc.integer({ min: 0, max: 255 });
    fc.assert(
      fc.property(fc.tuple(octet, octet, octet, octet), ([a, b, c, d]) => {
        const dotted = `${a}.${b}.${c}.${d}`;
        const hex = `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
        const expected = isPublicAddress(dotted);
        expect(classify([`::ffff:${dotted}`, `::ffff:${hex}`, `::FFFF:${hex.toUpperCase()}`]).map(([, v]) => v)).toEqual([expected, expected, expected]);
      }),
      { numRuns: 500 },
    );
  });
});
