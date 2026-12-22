// Is an IP address text a public, global unicast address? (REQ-NOT-002, REQ-AGT-003.) Pure, no I/O.
// The address is parsed to its bytes and judged on them, so the spelling does not matter. Ranges follow
// the IANA special-purpose address registries; anything that is not an address is not public.

type Cidr = readonly [bytes: readonly number[], bits: number];

function parseV4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255)) return null;
  return parts.map(Number);
}

/** The 16 bytes of an IPv6 address; a zone id, brackets or any other decoration is refused. */
function parseV6(text: string): number[] | null {
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const groups = halves.map((half) => (half === '' ? [] : half.split(':')));
  const tail = groups[groups.length - 1]!;
  const dotted = tail[tail.length - 1]?.includes('.') ? parseV4(tail.pop()!) : [];
  if (!dotted) return null;
  if (!groups.flat().every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const [head, rest = []] = groups.map((g) => g.flatMap((h) => [parseInt(h, 16) >> 8, parseInt(h, 16) & 0xff]));
  const bytes = [...rest, ...dotted];
  const zeros = 16 - head!.length - bytes.length;
  // '::' stands for at least one group of zeros; without it every group is written out.
  if (halves.length === 2 ? zeros < 2 : zeros !== 0) return null;
  return [...head!, ...new Array<number>(zeros).fill(0), ...bytes];
}

function cidr(text: string): Cidr {
  const [address, bits] = text.split('/') as [string, string];
  return [(address.includes(':') ? parseV6(address) : parseV4(address))!, Number(bits)];
}

const within = (ip: readonly number[], [bytes, bits]: Cidr): boolean =>
  bytes.every((b, i) => {
    const width = Math.min(8, Math.max(0, bits - i * 8));
    return ip[i]! >> (8 - width) === b >> (8 - width);
  });

const SPECIAL_V4 = [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24', '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
].map(cidr);

const GLOBAL_UNICAST_V6 = cidr('2000::/3');
const SPECIAL_V6 = ['2001::/23', '2001:db8::/32', '2620:4f:8000::/48', '3fff::/20'].map(cidr);

// Forms that carry an IPv4 address are judged by the address they carry.
const CARRIES_V4_LAST = ['::ffff:0:0/96', '::/96', '64:ff9b::/96'].map(cidr);
const SIX_TO_FOUR = cidr('2002::/16');
const TEREDO = cidr('2001::/32');

const publicV4 = (ip: readonly number[]): boolean => !SPECIAL_V4.some((range) => within(ip, range));

export function isPublicAddress(address: string): boolean {
  if (!address.includes(':')) {
    const v4 = parseV4(address);
    return v4 !== null && publicV4(v4);
  }
  const ip = parseV6(address);
  if (!ip) return false;
  if (CARRIES_V4_LAST.some((range) => within(ip, range))) return publicV4(ip.slice(12));
  if (within(ip, SIX_TO_FOUR)) return publicV4(ip.slice(2, 6));
  // Teredo: the server's address, and the client's with every bit inverted.
  if (within(ip, TEREDO)) return publicV4(ip.slice(4, 8)) && publicV4(ip.slice(12).map((b) => b ^ 0xff));
  return within(ip, GLOBAL_UNICAST_V6) && !SPECIAL_V6.some((range) => within(ip, range));
}
