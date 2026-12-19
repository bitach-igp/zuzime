// The requester's public address, from X-Forwarded-For (T-0069), shared by the staff-console audit trail (us-banking) and the passkey
// ceremony rate limit (T-1229). The internet-facing ALB always appends the public peer it saw. A request with NO public entry came through
// the internal ALB: a job, a test, a health check, or a server relaying for a browser (the staff console), which must forward the browser's
// address itself (T-1231). `clientIp` returns undefined for it, and a caller that counts per address must not count it (never one shared
// "undefined" bucket).
import type { HttpRequest } from './http.ts';

const IP = /^[0-9a-f.:]{3,45}$/i;

/** Loopback, link-local, RFC 1918, carrier-grade NAT and IPv6 unique-local: an address only a host inside our network can send from. */
export function isPrivateIp(ip: string): boolean {
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(ip);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  return /^(?:::1?|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(ip);
}

/**
 * The requester's address (T-0069): the last public entry the load balancer appended to X-Forwarded-For (an earlier one is the client's to
 * forge). Behind the internet-facing ALB the last entry is the peer the ALB saw, so it is the client. The console's calls arrive on the
 * internal ALB, which appends the console task's own private address after the staff member's: one trailing private entry is that hop and
 * is skipped, so the entry before it (the one the console forwarded from its own ALB's last entry) is the client. Only a host inside our
 * network can connect from a private address (the internet-facing ALB never sees one, and its NAT gateway is a public address), so a
 * client cannot make the API skip a real client entry, and an address in a private range is never returned as a client's.
 */
export function clientIp(req: HttpRequest): string | undefined {
  const hops = (req.headers['x-forwarded-for'] ?? '').split(',').map((h) => h.trim());
  let last = hops.pop();
  if (last !== undefined && IP.test(last) && isPrivateIp(last)) last = hops.pop();
  return last && IP.test(last) && !isPrivateIp(last) ? last : undefined;
}

/**
 * T-1692: the key a per-address rate limit counts under. IPv4: the address. IPv6: its /64 (`v6:` and the first four 16-bit groups, written in
 * full), because one subscriber is routed a whole /64 and can use any address in it, so counting single IPv6 addresses is no limit at all. An
 * IPv4-mapped IPv6 address is the IPv4 address. Anything that does not parse is returned as it came (`clientIp` already admits only address-shaped text).
 */
export function rateBucketOf(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!ip.includes(':')) return ip;
  const halves = ip.toLowerCase().split('::');
  if (halves.length > 2) return ip;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return ip;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return ip;
  return `v6:${groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':')}`;
}
