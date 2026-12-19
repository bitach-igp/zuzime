// T-1229 (TST-AUTH-001, TST-AUTH-002, TST-AUTH-006): the per-address limit on the passkey ceremony routes, on the in-memory repository
// with a limit of 5 a minute. The repository is handed only the blind index, never the address.
import { randomBytes } from 'node:crypto';
import { Secret } from '@zuz/domain';
import { describe, expect, it } from 'vitest';
import { createPiiCipher } from '../crypto/pii.ts';
import type { HttpRequest } from '../http.ts';
import { makeRequest } from '../test-http.ts';
import { CeremonyRateLimiter } from './rate-limit.ts';
import { InMemoryIdentityRepository } from './repository.ts';
import type { SqlClient } from '../db.ts';

const T0 = Date.parse('2026-12-07T10:00:10.000Z'); // 10 s into a minute
const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

const on = (path: string, xff: string | undefined, at = T0): HttpRequest => makeRequest({ method: 'POST', path, ...(xff === undefined ? {} : { headers: { 'x-forwarded-for': xff } }), now: new Date(at) });
const from = (xff: string | undefined, at = T0): HttpRequest => on('/auth/passkeys/authenticate', xff, at);

function build(limitPerMinute = 5) {
  const repo = new InMemoryIdentityRepository();
  const seen: unknown[][] = [];
  const spy = {
    hitAuthRate: (...args: Parameters<InMemoryIdentityRepository['hitAuthRate']>) => {
      seen.push(args);
      return repo.hitAuthRate(...args);
    },
  };
  return { limiter: new CeremonyRateLimiter({ repo: spy, index: (v, c) => pii.index(v, c), limitPerMinute }), seen };
}

describe('CeremonyRateLimiter counts an IPv6 client by its /64 (T-1692)', () => {
  it('addresses of one /64 share the minute\'s count; another /64 and an IPv4 address do not', async () => {
    const { limiter } = build(3);
    for (const host of ['1', '2', '3']) await limiter.check(from(`2001:db8:5:6::${host}`));
    await expect(limiter.check(from('2001:db8:5:6:aaaa::9'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await limiter.check(from('2001:db8:5:7::1'));
    await limiter.check(from('203.0.113.9'));
  });
});

describe('CeremonyRateLimiter bucket context and limit override (T-1509)', () => {
  it('two limiters over one repository with different bucket contexts keep separate counts for one address', async () => {
    const repo = new InMemoryIdentityRepository();
    const make = (bucketContext?: string) => new CeremonyRateLimiter({ repo, index: (v, c) => pii.index(v, c), limitPerMinute: 2, ...(bucketContext ? { bucketContext } : {}) });
    const [member, staff] = [make(), make('identity.auth_rate_bucket.staff')];
    for (let i = 0; i < 2; i++) await member.check(from('203.0.113.7'));
    await expect(member.check(from('203.0.113.7'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    for (let i = 0; i < 2; i++) await staff.check(from('203.0.113.7'));
    await expect(staff.check(from('203.0.113.7'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });
  it('checkKey takes its own limit for one call', async () => {
    const { limiter } = build(5);
    for (let i = 0; i < 2; i++) await limiter.checkKey('k', 'ctx', new Date(T0), 'fixed', undefined, 2);
    await expect(limiter.checkKey('k', 'ctx', new Date(T0), 'fixed', undefined, 2)).rejects.toMatchObject({ code: 'RATE_LIMITED', message: 'fixed' });
  });
});

describe('CeremonyRateLimiter (T-1229)', () => {
  it('passes five calls from one address and refuses the sixth with RATE_LIMITED and the seconds to the end of the minute', async () => {
    const { limiter } = build();
    for (let i = 0; i < 5; i++) await limiter.check(from('203.0.113.7'));
    await expect(limiter.check(from('203.0.113.7'))).rejects.toMatchObject({ code: 'RATE_LIMITED', extra: { retryAfterSeconds: 50 } });
  });

  it('retryAfterSeconds is at least 1, even in the last millisecond of the window', async () => {
    const { limiter } = build();
    const last = Date.parse('2026-12-07T10:00:59.999Z');
    for (let i = 0; i < 5; i++) await limiter.check(from('203.0.113.7', last));
    await expect(limiter.check(from('203.0.113.7', last))).rejects.toMatchObject({ extra: { retryAfterSeconds: 1 } });
  });

  it('the first call of the next window passes', async () => {
    const { limiter } = build();
    for (let i = 0; i < 5; i++) await limiter.check(from('203.0.113.7'));
    await expect(limiter.check(from('203.0.113.7'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await limiter.check(from('203.0.113.7', Date.parse('2026-12-07T10:01:00.000Z')));
  });

  it('a second address has its own count', async () => {
    const { limiter } = build();
    for (let i = 0; i < 5; i++) await limiter.check(from('203.0.113.7'));
    await expect(limiter.check(from('203.0.113.7'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    for (let i = 0; i < 5; i++) await limiter.check(from('198.51.100.20'));
  });

  it('the three routes share one count per address', async () => {
    const a = build();
    for (let i = 0; i < 3; i++) await a.limiter.check(on('/auth/passkeys/authenticate', '203.0.113.7'));
    for (let i = 0; i < 2; i++) await a.limiter.check(on('/auth/step-up', '203.0.113.7'));
    await expect(a.limiter.check(on('/auth/passkeys/register', '203.0.113.7'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    // Three option calls on authenticatePasskey and three on stepUp: the sixth is refused.
    const b = build();
    for (let i = 0; i < 3; i++) await b.limiter.check(on('/auth/passkeys/authenticate', '203.0.113.7'));
    for (let i = 0; i < 2; i++) await b.limiter.check(on('/auth/step-up', '203.0.113.7'));
    await expect(b.limiter.check(on('/auth/step-up', '203.0.113.7'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('a request with no public address is not counted and passes', async () => {
    const { limiter, seen } = build();
    for (let i = 0; i < 20; i++) {
      await limiter.check(from(undefined));
      await limiter.check(from('10.0.0.5'));
      await limiter.check(from('10.0.0.5, 172.16.4.2'));
      await limiter.check(from('not an address'));
    }
    expect(seen).toEqual([]);
  });

  it('the repository is handed only the 32-byte HMAC of the address, never the address', async () => {
    const { limiter, seen } = build();
    await limiter.check(from('203.0.113.7'));
    await limiter.check(from('2001:db8::7'));
    expect(seen).toHaveLength(2);
    for (const args of seen) {
      const index = args[0] as Uint8Array;
      expect(index.length).toBe(32);
      const text = [Buffer.from(index).toString('latin1'), Buffer.from(index).toString('hex'), Buffer.from(index).toString('base64'), JSON.stringify(args), ...args.slice(1).map(String)].join('|');
      expect(text).not.toContain('203.0.113.7');
      expect(text).not.toContain('2001:db8');
    }
  });
});

// T-1377 (TST-WAL-015): checkKey counts any subject under a context in the same one-minute buckets.
describe('CeremonyRateLimiter.checkKey (T-1377)', () => {
  const now = new Date(T0);

  it('passes the limit and refuses the next with the given detail and 1..60 seconds; the next minute passes again', async () => {
    const { limiter } = build();
    for (let i = 0; i < 5; i++) await limiter.checkKey('p1', 'ctx.a', now, 'x');
    const err = await limiter.checkKey('p1', 'ctx.a', now, 'x').catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'RATE_LIMITED', message: 'x' });
    const seconds = (err as { extra: { retryAfterSeconds: number } }).extra.retryAfterSeconds;
    expect(seconds).toBeGreaterThanOrEqual(1);
    expect(seconds).toBeLessThanOrEqual(60);
    await limiter.checkKey('p1', 'ctx.a', new Date(Date.parse('2026-12-07T10:01:00.000Z')), 'x');
  });

  it('counts contexts and subjects apart, and a subject equal to an address does not share the address bucket', async () => {
    const { limiter } = build();
    for (let i = 0; i < 5; i++) await limiter.checkKey('p1', 'ctx.a', now, 'x');
    await expect(limiter.checkKey('p1', 'ctx.a', now, 'x')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    for (let i = 0; i < 5; i++) await limiter.checkKey('p1', 'ctx.b', now, 'x');
    for (let i = 0; i < 5; i++) await limiter.checkKey('p2', 'ctx.a', now, 'x');
    for (let i = 0; i < 5; i++) await limiter.checkKey('203.0.113.7', 'ctx.a', now, 'x');
    for (let i = 0; i < 5; i++) await limiter.check(from('203.0.113.7'));
    await expect(limiter.check(from('203.0.113.7'))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('a ceremony check that opens a new minute does not drop a keyed bucket of the current minute', async () => {
    const { limiter } = build();
    const next = Date.parse('2026-12-07T10:01:10.000Z');
    for (let i = 0; i < 5; i++) await limiter.checkKey('p1', 'ctx.a', new Date(next), 'x');
    await limiter.check(from('203.0.113.7', next + 1000));
    await expect(limiter.checkKey('p1', 'ctx.a', new Date(next), 'x')).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });
});

// T-1412 (TST-WAL-015): a caller inside a transaction hands its client to the repository, as the fourth argument of hitAuthRate.
describe('CeremonyRateLimiter.checkKey with a client (T-1412)', () => {
  const now = new Date(T0);
  const client: SqlClient = { query: async () => ({ rows: [], rowCount: 0 }) };

  it('hands that client to hitAuthRate, and check(req) and checkKey without one hand undefined', async () => {
    const { limiter, seen } = build();
    await limiter.checkKey('p1', 'ctx.a', now, 'x', client);
    await limiter.checkKey('p1', 'ctx.a', now, 'x');
    await limiter.check(from('203.0.113.7'));
    expect(seen).toHaveLength(3);
    expect(seen[0]).toHaveLength(4);
    expect(seen[0]![3]).toBe(client);
    expect(seen[1]![3]).toBeUndefined();
    expect(seen[2]![3]).toBeUndefined();
  });

  it('counts and refuses exactly as without a client', async () => {
    const { limiter } = build();
    for (let i = 0; i < 5; i++) await limiter.checkKey('p1', 'ctx.a', now, 'x', client);
    await expect(limiter.checkKey('p1', 'ctx.a', now, 'x', client)).rejects.toMatchObject({ code: 'RATE_LIMITED', message: 'x', extra: { retryAfterSeconds: 50 } });
  });
});
