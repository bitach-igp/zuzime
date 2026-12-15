// The browser's address as the admin's own load balancer saw it (T-1499, REQ-AUTH-009): pure, no I/O.
// There is no IP gate any more; the address is only forwarded to the API (T-1490) and counted by the WAF (T-1500).

function parseIpv4(s: string): bigint | undefined {
  const parts = s.split('.');
  if (parts.length !== 4) return undefined;
  let out = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return undefined;
    const n = Number(p);
    if (n > 255) return undefined;
    out = (out << 8n) | BigInt(n);
  }
  return out;
}

function parseIpv6(s: string): bigint | undefined {
  // Strip a zone id (fe80::1%eth0) and brackets.
  const bare = s.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  if (bare.length === 0 || bare.includes(':::')) return undefined;
  const halves = bare.split('::');
  if (halves.length > 2) return undefined;
  const toGroups = (part: string): number[] | undefined => {
    if (part === '') return [];
    const groups: number[] = [];
    const items = part.split(':');
    for (let i = 0; i < items.length; i++) {
      const item = items[i] ?? '';
      if (i === items.length - 1 && item.includes('.')) {
        const v4 = parseIpv4(item);
        if (v4 === undefined) return undefined;
        groups.push(Number(v4 >> 16n), Number(v4 & 0xffffn));
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(item)) return undefined;
      groups.push(parseInt(item, 16));
    }
    return groups;
  };
  const head = toGroups(halves[0] ?? '');
  const tail = halves.length === 2 ? toGroups(halves[1] ?? '') : [];
  if (!head || !tail) return undefined;
  let groups: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return undefined;
    groups = [...head, ...new Array<number>(fill).fill(0), ...tail];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return undefined;
  let out = 0n;
  for (const g of groups) out = (out << 16n) | BigInt(g);
  return out;
}

/** True for a plain IPv4 or IPv6 address: no brackets, zone id, port or CIDR suffix. */
function isIpAddress(text: string): boolean {
  if (text.length === 0 || /[[\]%/\s]/.test(text)) return false;
  if (!text.includes(':')) return parseIpv4(text) !== undefined;
  return parseIpv6(text) !== undefined;
}

/**
 * The browser's address: the LAST `x-forwarded-for` entry, the one the admin's own ALB appended for the peer it
 * saw. Earlier entries are whatever the client sent, so they never count. `x-real-ip` is not read: nothing in
 * front of the console sets it. Anything that is not an IP address answers undefined.
 */
export function browserIpFrom(headers: { get(name: string): string | null }): string | undefined {
  const xff = headers.get('x-forwarded-for');
  if (!xff) return undefined;
  const last = xff.split(',').at(-1)?.trim();
  return last && isIpAddress(last) ? last : undefined;
}
