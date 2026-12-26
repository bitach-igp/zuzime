// T-0648 client tests (REQ-INS-022): the base URL and token are required, the `data` envelope is unwrapped, lists page to
// their total, Crowded's errors keep their status, and a token never appears in an error.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrowdedApiError, CrowdedClient, CrowdedTransportError } from './client.ts';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const client = (fetch: typeof globalThis.fetch, onAuthFailure?: (s: number) => void) =>
  new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1/', token: 'tok_secret_value', fetch, ...(onAuthFailure ? { onAuthFailure } : {}) });

describe('CrowdedClient', () => {
  it('needs an https base URL and a token', () => {
    expect(() => new CrowdedClient({ baseUrl: 'http://x.test', token: 't' })).toThrow(/https/);
    expect(() => new CrowdedClient({ baseUrl: '', token: 't' })).toThrow(/https/);
    expect(() => new CrowdedClient({ baseUrl: 'https://x.test', token: '' })).toThrow(/token/);
  });

  it('sends the bearer token, wraps a body in data and unwraps the answer', async () => {
    const f = vi.fn(async () => json(201, { data: { id: 7 }, meta: { x: 1 } }));
    const r = await client(f).post('/organizations', { name: 'A' });
    expect(r).toEqual({ status: 201, data: { id: 7 }, meta: { x: 1 } });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://sandbox.fake.invalid/api/v1/organizations');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok_secret_value');
    expect(JSON.parse(init.body as string)).toEqual({ data: { name: 'A' } });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('pages to meta.pagination.total, and stops at a short page when there is no total', async () => {
    const rows = [1, 2, 3, 4, 5];
    const withTotal = vi.fn(async (u: string | URL | Request) => {
      const q = new URL(String(u)).searchParams;
      const off = Number(q.get('pagination[offset]'));
      return json(200, { data: rows.slice(off, off + 2), meta: { pagination: { total: 5 } } });
    });
    const got: unknown[] = [];
    for await (const x of client(withTotal).list('/things', {}, 100)) got.push(x);
    expect(got).toEqual(rows);
    expect(withTotal).toHaveBeenCalledTimes(3);

    const noTotal = vi.fn(async (u: string | URL | Request) => {
      const off = Number(new URL(String(u)).searchParams.get('pagination[offset]'));
      return json(200, { data: rows.slice(off, off + 2) });
    });
    const again: unknown[] = [];
    for await (const x of client(noTotal).list('/things', {}, 2)) again.push(x);
    expect(again).toEqual(rows);
  });

  // T-1665: `GET /chapters/{id}/accounts` was observed on the sandbox 2026-12-17 answering `{ "data": { "data": [...], "meta": { "pagination": ... } } }`
  // (no top-level `meta`), while the counterparty, chapter and contact lists answer a flat `{ "data": [...], "meta": ... }`.
  // `list` reads both shapes; `get` still returns the envelope as it always did.
  describe('a nested list answer (T-1665)', () => {
    const nested = (items: unknown[], total?: number) => ({ data: { data: items, meta: { pagination: total === undefined ? {} : { total } } } });
    const pager = (rows: unknown[], size: number, shape: (items: unknown[]) => unknown) =>
      vi.fn(async (u: string | URL | Request) => {
        const off = Number(new URL(String(u)).searchParams.get('pagination[offset]'));
        return json(200, shape(rows.slice(off, off + size)));
      });
    const read = async (f: typeof globalThis.fetch, limit?: number) => {
      const got: unknown[] = [];
      for await (const x of client(f).list('/things', {}, limit)) got.push(x);
      return got;
    };

    it('lists the items of `data.data`', async () => {
      const f = vi.fn(async () => json(200, nested([{ id: 'a' }, { id: 'b' }], 2)));
      expect(await read(f)).toEqual([{ id: 'a' }, { id: 'b' }]);
      expect(f).toHaveBeenCalledTimes(1);
    });

    it('pages by `data.meta.pagination.total`', async () => {
      const rows = [1, 2, 3, 4, 5];
      const f = pager(rows, 2, (items) => nested(items, 5));
      expect(await read(f, 2)).toEqual(rows);
      expect(f).toHaveBeenCalledTimes(3);
      // The last page is full: only the total tells the list to stop, so there is no third call.
      const full = pager([1, 2, 3, 4], 2, (items) => nested(items, 4));
      expect(await read(full, 2)).toEqual([1, 2, 3, 4]);
      expect(full).toHaveBeenCalledTimes(2);
    });

    it('stops at a short page when the nested meta has no total', async () => {
      const rows = [1, 2, 3, 4, 5];
      const f = pager(rows, 2, (items) => nested(items));
      expect(await read(f, 2)).toEqual(rows);
      expect(f).toHaveBeenCalledTimes(3);
    });

    it('falls back to the top-level meta for the total when the nested meta has none', async () => {
      const rows = [1, 2, 3, 4];
      // A full last page would ask once more under the short-page rule; the top-level total ends it at two calls.
      const f = pager(rows, 2, (items) => ({ data: { data: items }, meta: { pagination: { total: 4 } } }));
      expect(await read(f, 2)).toEqual(rows);
      expect(f).toHaveBeenCalledTimes(2);
      // The same when the nested meta is there but holds no pagination.
      const g = pager(rows, 2, (items) => ({ data: { data: items, meta: {} }, meta: { pagination: { total: 4 } } }));
      expect(await read(g, 2)).toEqual(rows);
      expect(g).toHaveBeenCalledTimes(2);
    });

    it('the nested total wins over a different top-level one', async () => {
      const rows = [1, 2, 3, 4];
      const f = pager(rows, 2, (items) => ({ data: { data: items, meta: { pagination: { total: 4 } } }, meta: { pagination: { total: 99 } } }));
      expect(await read(f, 2)).toEqual(rows);
      expect(f).toHaveBeenCalledTimes(2);
    });

    it('an empty `data.data` yields nothing and stops after one call', async () => {
      const f = vi.fn(async () => json(200, nested([], 7)));
      expect(await read(f)).toEqual([]);
      expect(f).toHaveBeenCalledTimes(1);
    });

    it('a record whose `data` is not an array yields nothing and does not loop', async () => {
      for (const body of [{ data: { data: { id: 'a' } } }, { data: { data: 'x', meta: { pagination: { total: 5 } } } }, { data: { id: 'a' } }, { data: { meta: { pagination: { total: 5 } } } }, { data: null }, {}]) {
        const f = vi.fn(async () => json(200, body));
        expect(await read(f)).toEqual([]);
        expect(f).toHaveBeenCalledTimes(1);
      }
    });

    it('`get` still returns the envelope as sent: data is the record, meta is the top-level one', async () => {
      const r = await client(async () => json(200, { data: { data: [1], meta: { pagination: { total: 1 } } } })).get('/things');
      expect(r).toEqual({ status: 200, data: { data: [1], meta: { pagination: { total: 1 } } }, meta: {} });
    });
  });

  describe('a list with a limit (T-2236, REQ-INS-022)', () => {
    let clock = 0;
    const BOUND = { maxPages: 3, maxMs: 1_000 };
    /** `rows` two a page, each page taking `ms`. */
    const pager = (rows: unknown[], ms = 0, total = true) =>
      vi.fn(async (u: string | URL | Request) => {
        clock += ms;
        const off = Number(new URL(String(u)).searchParams.get('pagination[offset]'));
        return json(200, { data: rows.slice(off, off + 2), ...(total ? { meta: { pagination: { total: rows.length } } } : {}) });
      });
    const read = async (f: typeof globalThis.fetch, bound?: { maxPages: number; maxMs: number }, each: () => void = () => undefined) => {
      const got: unknown[] = [];
      for await (const x of client(f).list('/things', {}, 2, bound)) {
        got.push(x);
        each();
      }
      return got;
    };
    const upTo = (n: number) => Array.from({ length: n }, (_, i) => i);
    beforeEach(() => {
      clock = 0;
      vi.spyOn(globalThis.performance, 'now').mockImplementation(() => clock);
    });
    afterEach(() => vi.restoreAllMocks());

    it('reads to its end when the end is on the last allowed page', async () => {
      const f = pager(upTo(6));
      expect(await read(f, BOUND)).toEqual(upTo(6));
      expect(f).toHaveBeenCalledTimes(3);
    });

    it.each([true, false])('past its page limit is cut short, never read as ended (total given: %s)', async (total) => {
      const f = pager(upTo(7), 0, total);
      await expect(read(f, BOUND)).rejects.toBeInstanceOf(CrowdedTransportError);
      expect(f).toHaveBeenCalledTimes(3);
    });

    it('past its time is cut short, between pages and between items', async () => {
      const slow = pager(upTo(6), 600);
      await expect(read(slow, BOUND)).rejects.toBeInstanceOf(CrowdedTransportError);
      expect(slow).toHaveBeenCalledTimes(2);
      // The reader is slow over an item: the next one is not handed out.
      let seen = 0;
      await expect(read(pager(upTo(2)), BOUND, () => ((seen += 1), (clock += 1_000)))).rejects.toBeInstanceOf(CrowdedTransportError);
      expect(seen).toBe(1);
      // The time goes on a page's last item: no further page is asked for.
      let handed = 0;
      const two = pager(upTo(4));
      await expect(read(two, BOUND, () => void (++handed === 2 && (clock += 1_000)))).rejects.toBeInstanceOf(CrowdedTransportError);
      expect(two).toHaveBeenCalledTimes(1);
    });

    it('gives each request no longer than the time left', async () => {
      const spy = vi.spyOn(AbortSignal, 'timeout');
      await read(pager(upTo(4), 300), BOUND);
      expect(spy.mock.calls.map((c) => c[0])).toEqual([1_000, 700]);
    });

    it('a list without a limit reads every page, however long it takes, with the client\'s own timeout', async () => {
      const spy = vi.spyOn(AbortSignal, 'timeout');
      const f = pager(upTo(30), 60_000);
      expect(await read(f)).toEqual(upTo(30));
      expect(f).toHaveBeenCalledTimes(15);
      expect(new Set(spy.mock.calls.map((c) => c[0]))).toEqual(new Set([15_000]));
    });
  });

  it('keeps the status and code of an error, flags outages and credentials, and never carries the token', async () => {
    const seen: number[] = [];
    const f = vi.fn(async () => json(403, { type: 'ForbiddenError', statusCode: 403, message: 'No access', requestId: 'r1' }));
    const e = await client(f, (s) => seen.push(s)).get('/x').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CrowdedApiError);
    expect(e).toMatchObject({ status: 403, isAuth: true, isOutage: false, requestId: 'r1' });
    expect(seen).toEqual([403]);
    expect(String((e as Error).message) + JSON.stringify(e)).not.toContain('tok_secret_value');

    for (const [status, flag] of [[429, 'isOutage'], [503, 'isOutage'], [404, 'isMissing']] as const) {
      expect(await client(async () => json(status, { message: 'm' })).get('/x').catch((x: unknown) => x)).toMatchObject({ status, [flag]: true });
    }
    expect(await client(async () => json(400, { message: 'm', code: 'CANNOT_CANCEL' })).get('/x').catch((x: unknown) => x)).toMatchObject({ code: 'CANNOT_CANCEL' });
  });

  it('a network failure or a non-JSON success is a transport error', async () => {
    expect(await client(async () => Promise.reject(new Error('boom tok_secret_value'))).get('/x').catch((x: unknown) => x)).toBeInstanceOf(CrowdedTransportError);
    const e = await client(async () => new Response('<html>', { status: 200 })).get('/x').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CrowdedTransportError);
    expect(String((e as Error).message)).not.toContain('tok_secret_value');
  });
});
