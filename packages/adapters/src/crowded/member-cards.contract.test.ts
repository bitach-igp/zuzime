// CrowdedMemberCards passes memberCardContract against FakeCrowded unchanged, and pins what Crowded adds (T-1169, TST-CRD-003, REQ-CRD-003):
// strict `k:` refs with no request for a bad one, a read before every action and a table decision (a no-op or an illegal move sends no POST), the
// per-diem filter (a wallet or checking card is unknown), the answer checked before it is believed, a 4xx race read again, fixed error text, keys
// bound to a keyed hash with nothing of the card in the ledger, and a binding that the T-1149 guard does not refuse. The vendor's answers carry a last four
// digits, an expiry and a holder name on purpose: none may come out. The docs CONFIRM the five routes; what a repeat does is not documented, and the
// fake refuses it. Nothing here calls Crowded.
import { describe, expect, it, vi } from 'vitest';
import {
  MemberCardError,
  isFundingAccountPort,
  isMemberAccountPort,
  isMemberCardPort,
  isMemberSubAccountPort,
  isMirrorPort,
  type MemberCardPort,
  type MemberCardStatus,
} from '@zuz/ports';
import { memberCardContract, memberCardDetailsContract } from '@zuz/ports/contracts';
import { CrowdedClient } from './client.ts';
import { FakeCrowded } from './fake-crowded.ts';
import { InMemoryKeyLedger, type KeyLedger } from './institution-banking.ts';
import { CrowdedMemberAccounts } from './member-accounts.ts';
import { CrowdedMemberCards } from './member-cards.ts';
import { CrowdedMemberSubAccounts } from './member-sub-accounts.ts';
import { CrowdedMirror } from './mirror.ts';
import { CrowdedPerDiemAccounts } from './per-diem-accounts.ts';
import { parsePerDiemRef, toCents } from './map.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const UNAVAILABLE = 'The card provider is not available';
/** What the fake's card answers carry and no adapter output may ever contain. */
const LEAKS = ['4242', '2029-08', 'Card Holder Example', '0190a0a0-0000-7000-8000-'];
type Vendor = Parameters<FakeCrowded['setCardStatus']>[1];
const VENDOR: Record<MemberCardStatus, Vendor> = { active: 'Active', frozen: 'Frozen', closed: 'ClosedByCustomer', lost: 'Lost', stolen: 'Stolen' };

interface Over {
  ledger?: KeyLedger;
  hmacKey?: string;
  /** Wraps the fake's fetch (to cut, rewrite or fail an answer). */
  wrap?: (real: typeof globalThis.fetch) => typeof globalThis.fetch;
}

function harness(over: Over = {}) {
  const fake = new FakeCrowded({ token: TOKEN, pageSize: 2 });
  const chapter = fake.seedChapter('Home');
  const elsewhere = fake.seedChapter('Elsewhere');
  const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: over.wrap ? over.wrap(fake.fetch) : fake.fetch });
  const ledger = over.ledger ?? new InMemoryKeyLedger();
  const adapter = new CrowdedMemberCards({ client, hmacKey: over.hmacKey ?? MAC_KEY, ledger });
  /** A card of this chapter and its ref. */
  const card = (status: Vendor = 'Active', product: 'perdiem' | 'wallet' | 'checking' = 'perdiem', chapterId = chapter) => {
    const id = fake.addCard(chapterId, { status, product });
    return { id, ref: `k:${chapterId}:${id}` };
  };
  /** The owner ref the per-diem's open stores: the contact that holds the card. */
  const owner = (ref: string) => `o:${ref.split(':')[1]}:${fake.cardContactOf(ref.split(':')[2]!)}`;
  const posts = () => fake.calls.filter((c) => c.method === 'POST');
  return { fake, adapter, ledger, client, chapter, elsewhere, card, owner, posts };
}
type Harness = ReturnType<typeof harness>;

const world = new WeakMap<object, Harness>();
const make = (): MemberCardPort => {
  const h = harness();
  world.set(h.adapter, h);
  return h.adapter;
};
const w = (p: object) => world.get(p)!;
const idOf = (ref: string) => ref.split(':')[2]!;

memberCardContract('crowded member cards (fake)', make, {
  controls: {
    addCard: (p, status = 'active') => w(p).card(VENDOR[status]).ref,
    setStatus: (p, ref, status) => w(p).fake.setCardStatus(idOf(ref), VENDOR[status]),
    outage: (p, ref) => w(p).fake.cardOutage(idOf(ref)),
    loseAnswer: (p, ref) => w(p).fake.loseCardAnswer(idOf(ref)),
    applied: (p, ref) => w(p).fake.cardApplied(idOf(ref)),
  },
  authorizations: {
    authorize: (p, ref, minor, o) => {
      const id = w(p).fake.addAuthorization(idOf(ref), { amount: minor, at: new Date(o.at), ...(o.mcc ? { mcc: o.mcc } : {}), ...(o.status === 'declined' ? { status: 'Declined' } : {}), ...(o.recurring ? { recurring: true } : {}) });
      return `a:${ref.split(':')[1]}:${idOf(ref)}:${id}`;
    },
    increase: (p, ref, by) => w(p).fake.increaseAuthorization(ref.split(':')[3]!, by),
    cancel: (p, ref) => w(p).fake.setAuthorizationStatus(ref.split(':')[3]!, 'Canceled'),
    complete: (p, ref) => w(p).fake.setAuthorizationStatus(ref.split(':')[3]!, 'Completed'),
  },
});

memberCardDetailsContract('crowded member cards (fake)', make, {
  addCard: (p, status = 'active') => w(p).card(VENDOR[status]).ref,
  setStatus: (p, ref, status) => w(p).fake.setCardStatus(idOf(ref), VENDOR[status]),
  applied: (p, ref) => w(p).fake.cardApplied(idOf(ref)),
  ownerOf: (p, ref) => w(p).owner(ref),
});

// ---- the adapter's own cases ------------------------------------------------------------------------------------

const k = (n: number) => `card-key-${String(n).padStart(4, '0')}`;
const attempt = (p: Promise<unknown>) => p.then((v) => v, (e: unknown) => e);
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** Rewrites the answer of requests that match (method and path regex). */
const rewrite = (method: string, path: RegExp, make: (real: Response) => Response | Promise<Response>) => (real: typeof globalThis.fetch): typeof globalThis.fetch =>
  async (input, init) => {
    const res = await real(input, init);
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    return (init?.method ?? 'GET') === method && path.test(url.pathname) ? make(res) : res;
  };
/** A number as the vendor's JSON carries cents (the lint rule keeps literals under amount: for bigint). */
const wire = (n: number): number => n;
const POST = /\/cards\/\d+\/[a-z-]+$/;

describe('CrowdedMemberCards: refs, reads and the table (T-1169, TST-CRD-003)', () => {
  it('sends NO request for a malformed ref or a bad key, and parses the k kind strictly', async () => {
    const h = harness();
    const { ref } = h.card();
    const ch = h.chapter;
    for (const bad of ['', 'k:', 'k:../x', `${ref}:x`, ` ${ref}`, `k:${ch}:%2e%2e`, `k:${ch}:${'x'.repeat(65)}`, `d:${ch}:${idOf(ref)}`, `h:${ch}`]) {
      for (const p of [h.adapter.freezeCard(bad, k(1)), h.adapter.closeCard(bad, k(1)), h.adapter.cardStatus(bad)]) await expect(p, bad).rejects.toMatchObject({ code: 'UNKNOWN_CARD' });
    }
    await expect(h.adapter.freezeCard(ref, 'short')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(h.fake.calls).toHaveLength(0);
    expect(parsePerDiemRef('k', ref)).toEqual({ chapterId: ch, id: idOf(ref) });
    expect(parsePerDiemRef('d', ref)).toBeUndefined();
  });

  it('reads the card first: a legal move is one GET then one POST with no body; a no-op or an illegal move sends no POST', async () => {
    const h = harness();
    const a = h.card();
    expect(await h.adapter.freezeCard(a.ref, k(1))).toEqual({ status: 'frozen' });
    expect(h.fake.calls.map((c) => [c.method, c.path.replace(/\/cards\/\d+/, '/cards/ID').replace(/ch\d+/, 'CH')])).toEqual([['GET', '/chapters/CH/cards/ID'], ['POST', '/chapters/CH/cards/ID/freeze']]);
    expect(h.fake.calls[1]!.body).toBeUndefined();
    const before = h.fake.calls.length;
    expect(await h.adapter.freezeCard(a.ref, k(2))).toEqual({ status: 'frozen' });
    expect(h.fake.calls.slice(before).map((c) => c.method)).toEqual(['GET']);
    const ended = h.card('Lost');
    await expect(h.adapter.closeCard(ended.ref, k(3))).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    await expect(h.adapter.unfreezeCard(ended.ref, k(4))).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    expect(h.posts()).toHaveLength(1);
    expect(h.fake.cardApplied(ended.id)).toBe(0);
  });

  it('uses the docs\' paths for lost and stolen', async () => {
    const h = harness();
    const a = h.card();
    const b = h.card();
    await h.adapter.reportLost(a.ref, k(1));
    await h.adapter.reportStolen(b.ref, k(2));
    expect(h.posts().map((c) => c.path.replace(/^.*\/cards\/\d+\//, ''))).toEqual(['report-lost', 'report-stolen']);
    expect([h.fake.cardStatusOf(a.id), h.fake.cardStatusOf(b.id)]).toEqual(['Lost', 'Stolen']);
  });

  it('knows only per-diem cards of the chapter in the ref: a wallet or checking card, another chapter\'s card and an unknown id are UNKNOWN_CARD with no POST', async () => {
    const h = harness();
    const wallet = h.card('Active', 'wallet');
    const checking = h.card('Active', 'checking');
    const theirs = h.card('Active', 'perdiem', h.elsewhere);
    const named = `k:${h.chapter}:${theirs.id}`;
    for (const ref of [wallet.ref, checking.ref, named, `k:${h.chapter}:123`]) {
      await expect(h.adapter.freezeCard(ref, k(1)), ref).rejects.toMatchObject({ code: 'UNKNOWN_CARD' });
      await expect(h.adapter.cardStatus(ref), ref).rejects.toMatchObject({ code: 'UNKNOWN_CARD' });
    }
    expect(h.posts()).toHaveLength(0);
    expect(await h.adapter.cardStatus(theirs.ref)).toEqual({ status: 'active' });
    expect([wallet, checking, theirs].map((c) => h.fake.cardStatusOf(c.id))).toEqual(['Active', 'Active', 'Active']);
  });

  it('fails closed on a status the port does not model (Inactive, SuspectedFraud, unknown), for an action and a read, and binds no key', async () => {
    const h = harness();
    for (const [n, status] of (['Inactive', 'SuspectedFraud', 'Weird' as Vendor] as const).entries()) {
      const c = h.card(status);
      await expect(h.adapter.cardStatus(c.ref)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
      await expect(h.adapter.freezeCard(c.ref, k(n * 10 + 1))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
      await expect(h.adapter.closeCard(c.ref, k(n * 10 + 2))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      h.fake.setCardStatus(c.id, 'Active');
      expect(await h.adapter.freezeCard(c.ref, k(n * 10 + 1))).toEqual({ status: 'frozen' });
      h.fake.setCardStatus(c.id, 'Active');
      expect(await h.adapter.closeCard(c.ref, k(n * 10 + 2))).toEqual({ status: 'closed' });
    }
    expect(h.posts()).toHaveLength(6);
  });
});

describe('CrowdedMemberCards: the answer, refusals and failures (T-1169)', () => {
  it('does not believe an answer that is not the card in the status the table says, and binds nothing', async () => {
    for (const make of [
      (r: Response) => r, // control
      async (r: Response) => json(200, { data: { ...(((await r.json()) as { data: object }).data), status: 'Frozen' } }),
      async (r: Response) => json(200, { data: { ...(((await r.json()) as { data: object }).data), cardId: '1' } }),
      async (r: Response) => json(200, { data: { ...(((await r.json()) as { data: object }).data), status: 'Mystery' } }),
      () => json(200, { data: null }),
      async (r: Response) => new Response('<html>', { status: r.status }),
    ] as const) {
      const h = harness({ wrap: rewrite('POST', POST, make) });
      const c = h.card();
      const e = await attempt(h.adapter.closeCard(c.ref, k(1)));
      if (e instanceof Error) {
        expect(e).toBeInstanceOf(MemberCardError);
        expect(e).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
        // the vendor DID close it; the same key reads that and answers it, sending nothing more
        const before = h.posts().length;
        expect(await h.adapter.closeCard(c.ref, k(1))).toEqual({ status: 'closed' });
        expect(h.posts()).toHaveLength(before);
      } else expect(e).toEqual({ status: 'closed' });
      expect(h.fake.cardApplied(c.id)).toBe(1);
    }
  });

  it('reads the card again after a 4xx refusal (a race): the target is success, another end is ILLEGAL_TRANSITION, anything else is PROVIDER_UNAVAILABLE', async () => {
    const h = harness();
    const a = h.card();
    h.fake.cardRaceBefore(a.id, 'Frozen');
    expect(await h.adapter.freezeCard(a.ref, k(1))).toEqual({ status: 'frozen' });
    const b = h.card();
    h.fake.cardRaceBefore(b.id, 'Lost');
    await expect(h.adapter.closeCard(b.ref, k(2))).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    expect(h.fake.cardStatusOf(b.id)).toBe('Lost');
    const c = h.card();
    h.fake.cardRaceBefore(c.id, 'SuspectedFraud');
    await expect(h.adapter.freezeCard(c.ref, k(3))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    // none of them bound its key
    h.fake.setCardStatus(c.id, 'Active');
    expect(await h.adapter.freezeCard(c.ref, k(3))).toEqual({ status: 'frozen' });
    expect(await h.adapter.closeCard(b.ref, k(2)).catch((e: MemberCardError) => e.code)).toBe('ILLEGAL_TRANSITION');
  });

  it('maps a 404 on the POST to UNKNOWN_CARD and 401, 403, 429, 5xx and an unreadable body to PROVIDER_UNAVAILABLE, with the vendor\'s text never passed on', async () => {
    const echo = `card 4242424242424242 of Card Holder Example (4242)`;
    const cases: Array<[string, (r: Response) => Response, string]> = [
      ['404', () => json(404, { message: echo }), 'UNKNOWN_CARD'],
      ['401', () => json(401, { message: echo }), 'PROVIDER_UNAVAILABLE'],
      ['403', () => json(403, { message: echo }), 'PROVIDER_UNAVAILABLE'],
      ['429', () => json(429, { message: echo }), 'PROVIDER_UNAVAILABLE'],
      ['500', () => json(500, { message: echo }), 'PROVIDER_UNAVAILABLE'],
      ['503', () => json(503, { message: echo }), 'PROVIDER_UNAVAILABLE'],
      ['not json', () => new Response('<html>' + echo, { status: 200 }), 'PROVIDER_UNAVAILABLE'],
    ];
    for (const [what, make, code] of cases) {
      for (const [method, path] of [['POST', POST], ['GET', /\/cards\/\d+$/]] as const) {
        const h = harness({ wrap: rewrite(method, path, make) });
        const c = h.card();
        const e = await attempt(method === 'POST' ? h.adapter.freezeCard(c.ref, k(1)) : h.adapter.cardStatus(c.ref));
        expect(e, `${what} ${method}`).toBeInstanceOf(MemberCardError);
        expect(e, `${what} ${method}`).toMatchObject({ code });
        const text = `${(e as Error).message} ${JSON.stringify(e)} ${String(e)}`;
        for (const leak of [...LEAKS, '4242424242424242', c.id]) expect(text, `${what} ${method}`).not.toContain(leak);
      }
    }
  });

  it('does not believe a read that answers another card\'s id: PROVIDER_UNAVAILABLE, no POST, nothing bound', async () => {
    const GET = /\/cards\/\d+$/;
    const other = async (r: Response) => json(200, { data: { ...(((await r.json()) as { data: object }).data), cardId: '999999' } });
    const h = harness({ wrap: rewrite('GET', GET, other) });
    const c = h.card();
    for (const p of [h.adapter.cardStatus(c.ref), h.adapter.freezeCard(c.ref, k(1)), h.adapter.closeCard(c.ref, k(2))]) {
      await expect(p).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    }
    expect(h.posts()).toHaveLength(0);
    expect(h.fake.cardStatusOf(c.id)).toBe('Active');
    // nothing was bound: the same keys work once the read is honest
    const honest = new CrowdedMemberCards({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: h.fake.fetch }), hmacKey: MAC_KEY, ledger: h.ledger });
    expect(await honest.freezeCard(c.ref, k(1))).toEqual({ status: 'frozen' });
  });

  it('answers a rate limit on the read as PROVIDER_UNAVAILABLE and sends no POST', async () => {
    const h = harness();
    const c = h.card();
    h.fake.rateLimited = true;
    await expect(h.adapter.freezeCard(c.ref, k(1))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    expect(h.posts()).toHaveLength(0);
    h.fake.rateLimited = false;
    expect(await h.adapter.freezeCard(c.ref, k(1))).toEqual({ status: 'frozen' });
  });
});

describe('CrowdedMemberCards: keys, the ledger and privacy (T-1169)', () => {
  it('replays a bound key with NO request, also from a new adapter over the same ledger, and refuses other input under it with none', async () => {
    const ledger = new InMemoryKeyLedger();
    const h = harness({ ledger });
    const c = h.card();
    expect(await h.adapter.freezeCard(c.ref, k(1))).toEqual({ status: 'frozen' });
    const before = h.fake.calls.length;
    const again = new CrowdedMemberCards({ client: h.client, hmacKey: MAC_KEY, ledger });
    expect(await again.freezeCard(c.ref, k(1))).toEqual({ status: 'frozen' });
    await expect(again.closeCard(c.ref, k(1))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(again.freezeCard(h.card().ref, k(1))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(h.fake.calls.length).toBe(before + 0);
    // a different secret does not recognise the binding (the body is a keyed hash)
    const other = new CrowdedMemberCards({ client: h.client, hmacKey: 'another-mac-key-not-a-secret-0123456789', ledger });
    await expect(other.freezeCard(c.ref, k(1))).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('makes one POST for concurrent calls with one key, and one end for concurrent different ends on one card', async () => {
    const h = harness();
    const a = h.card();
    const [x, y] = await Promise.all([h.adapter.closeCard(a.ref, k(1)), h.adapter.closeCard(a.ref, k(1))]);
    expect(x).toEqual(y);
    expect(h.posts()).toHaveLength(1);
    const b = h.card();
    const rs = await Promise.all([h.adapter.reportLost(b.ref, k(2)), h.adapter.reportStolen(b.ref, k(3)), h.adapter.closeCard(b.ref, k(4))].map(attempt));
    expect(rs.filter((r) => r instanceof MemberCardError && r.code === 'ILLEGAL_TRANSITION')).toHaveLength(2);
    expect(h.fake.cardStatusOf(b.id)).toBe('Lost');
    expect(h.fake.cardApplied(b.id)).toBe(1);
  });

  it('makes one POST when one key is used at once on two DIFFERENT cards: the other call is IDEMPOTENCY_CONFLICT and its card is untouched', async () => {
    const h = harness();
    const a = h.card();
    const b = h.card();
    const rs = await Promise.all([h.adapter.freezeCard(a.ref, k(1)), h.adapter.freezeCard(b.ref, k(1))].map(attempt));
    expect(rs[0]).toEqual({ status: 'frozen' });
    expect(rs[1]).toBeInstanceOf(MemberCardError);
    expect(rs[1]).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(h.posts()).toHaveLength(1);
    expect([h.fake.cardStatusOf(a.id), h.fake.cardStatusOf(b.id)]).toEqual(['Frozen', 'Active']);
    expect(h.fake.cardApplied(b.id)).toBe(0);
  });

  it('stores only keyed hashes and statuses: no ref, id, last four digits, expiry or name in a ledger entry', async () => {
    const entries: string[] = [];
    const inner = new InMemoryKeyLedger();
    const ledger: KeyLedger = {
      get: (key) => inner.get(key),
      put: async (key, entry) => {
        entries.push(JSON.stringify([key, entry]));
        await inner.put(key, entry);
      },
      putIfAbsent: async (key, entry) => {
        entries.push(JSON.stringify([key, entry]));
        return inner.putIfAbsent(key, entry);
      },
    };
    const h = harness({ ledger });
    const c = h.card();
    await h.adapter.freezeCard(c.ref, k(1));
    await h.adapter.closeCard(c.ref, k(2));
    expect(entries).toHaveLength(2);
    for (const e of entries) {
      for (const leak of [...LEAKS, c.id, c.ref, h.chapter]) expect(e).not.toContain(leak);
      expect(e).toMatch(/"body":"[0-9a-f]{64}"/);
    }
    expect(JSON.parse(entries[1]!)[1].result).toEqual({ status: 'closed' });
  });

  it('refuses an hmacKey under 32 characters, and a ledger that fails is PROVIDER_UNAVAILABLE with fixed text', async () => {
    const client = harness().client;
    expect(() => new CrowdedMemberCards({ client, hmacKey: 'short' })).toThrow();
    const broken: KeyLedger = { get: async () => Promise.reject(new Error('postgres://user:pw@db/secret')), put: async () => Promise.reject(new Error('x')) };
    const h = harness({ ledger: broken });
    const c = h.card();
    const e = await attempt(h.adapter.freezeCard(c.ref, k(1)));
    expect(e).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    expect(JSON.stringify(e) + String(e)).not.toContain('postgres');
    expect(h.posts()).toHaveLength(0);
  });

  it('never returns or logs the last four digits, expiry or holder name the vendor sends', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    try {
      const h = harness();
      const c = h.card();
      const out: unknown[] = [await h.adapter.freezeCard(c.ref, k(1)), await h.adapter.cardStatus(c.ref), await h.adapter.unfreezeCard(c.ref, k(2)), await attempt(h.adapter.reportStolen(`k:${h.chapter}:1`, k(3)))];
      h.fake.setCardStatus(c.id, 'Lost');
      out.push(await attempt(h.adapter.freezeCard(c.ref, k(4))));
      for (const o of out) {
        const text = o instanceof Error ? `${o.message} ${JSON.stringify(o)} ${String(o)}` : JSON.stringify(o);
        for (const leak of LEAKS) expect(text).not.toContain(leak);
      }
      expect(out.slice(0, 3).every((o) => Object.keys(o as object).join() === 'status')).toBe(true);
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it('is found by isMemberCardPort and by none of the guards or classes ADR-019 retired (T-1149)', () => {
    const h = harness();
    expect(isMemberCardPort(h.adapter)).toBe(true);
    expect([isFundingAccountPort(h.adapter), isMemberSubAccountPort(h.adapter), isMirrorPort(h.adapter), isMemberAccountPort(h.adapter)]).toEqual([false, false, false, false]);
    expect([CrowdedMirror, CrowdedMemberAccounts, CrowdedMemberSubAccounts, CrowdedPerDiemAccounts].map((cls) => h.adapter instanceof cls)).toEqual([false, false, false, false]);
  });
});

describe('FakeCrowded cards (T-1169): the routes, the lifecycle and the per-diem filter', () => {
  const call = async (h: Harness, method: 'GET' | 'POST', path: string, query = '') => {
    const res = await h.fake.fetch(`${BASE}/chapters/${h.chapter}${path}${query}`, { method, headers: { authorization: `Bearer ${TOKEN}` } });
    return { status: res.status, body: (await res.json()) as { data?: unknown; code?: string } };
  };

  it('lists checking and wallet cards by default and a per-diem card only with filter[depositProduct][]=perdiem', async () => {
    const h = harness();
    const pd = h.card('Active', 'perdiem');
    const wallet = h.card('Active', 'wallet');
    const checking = h.card('Active', 'checking');
    h.card('Active', 'perdiem', h.elsewhere);
    const ids = async (query: string) => ((await call(h, 'GET', '/cards', query)).body.data as { cardId: string }[]).map((c) => c.cardId).sort();
    expect(await ids('')).toEqual([wallet.id, checking.id].sort());
    expect(await ids('?filter[depositProduct][]=perdiem')).toEqual([pd.id]);
    expect(await ids('?filter[depositProduct][]=perdiem,wallet')).toEqual([pd.id, wallet.id].sort());
  });

  it('follows the docs\' lifecycle: freeze only from Active, unfreeze only from Frozen, the ends from Active or Frozen, a repeat is a 409', async () => {
    const h = harness();
    const c = h.card();
    const act = async (a: string) => (await call(h, 'POST', `/cards/${c.id}/${a}`)).status;
    expect([await act('unfreeze'), await act('freeze'), await act('freeze'), await act('unfreeze')]).toEqual([409, 200, 409, 200]);
    expect(await act('freeze')).toBe(200);
    expect([await act('close'), await act('close'), await act('report-lost'), await act('freeze')]).toEqual([200, 409, 409, 409]);
    expect(h.fake.cardApplied(c.id)).toBe(4);
    expect((await call(h, 'POST', '/cards/999999/freeze')).status).toBe(404);
    expect((await call(h, 'GET', `/cards/${h.card('Active', 'perdiem', h.elsewhere).id}`)).status).toBe(404);
    expect((await call(h, 'POST', `/cards/${c.id}/replace`)).status).toBe(404);
  });
});

describe('CrowdedMemberCards authorizations (T-1445, TST-CRD-005)', () => {
  const FROM = '2026-12-01T00:00:00.000Z';
  const TO = '2026-12-02T00:00:00.000Z';
  const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 0, min));
  const read = async (a: MemberCardPort, cardRef: string, from = FROM, to = TO) => {
    const out = [];
    for await (const x of a.authorizations({ cardRef, from, to })) out.push(x);
    return out;
  };
  const listCalls = (h: Harness) => h.fake.calls.filter((c) => c.method === 'GET' && c.path.endsWith('/authorizations'));

  it('A1: sends the window and sort to the list route, and cuts the vendor\'s inclusive bounds to [from, to)', async () => {
    const h = harness();
    const { id, ref } = h.card();
    for (const m of [0, 30, 60 * 24]) h.fake.addAuthorization(id, { amount: 5n, at: at(m) });
    expect((await read(h.adapter, ref)).map((x) => x.createdAt)).toEqual([at(0).toISOString(), at(30).toISOString()]);
    expect(listCalls(h)[0]!.query).toMatchObject({ 'filter[createdAt][min]': FROM, 'filter[createdAt][max]': TO, 'sort[direction]': 'asc' });
  });

  it('A2: reads three pages and returns each authorization once', async () => {
    const h = harness();
    const { id, ref } = h.card();
    for (let m = 0; m < 5; m++) h.fake.addAuthorization(id, { amount: BigInt(m), at: at(m) });
    const got = await read(h.adapter, ref);
    expect(got.map((x) => x.amount.minor)).toEqual([0n, 1n, 2n, 3n, 4n]);
    expect(listCalls(h).map((c) => c.query['pagination[offset]'])).toEqual(['0', '2', '4']);
  });

  it('A3: an increase shows the new amount in USD bigint cents, and the row keeps its createdAt', async () => {
    const h = harness();
    const { id, ref } = h.card();
    const a = h.fake.addAuthorization(id, { amount: 1000n, at: at(5), mcc: '5812', recurring: true });
    const res = await h.client.post('/sandbox/card-authorizations/' + a + '/increase', { amount: toCents({ minor: 250n, currency: 'USD' }), recurring: true });
    expect(res.status).toBe(200);
    expect(await read(h.adapter, ref)).toEqual([{ authorizationRef: `a:${h.chapter}:${id}:${a}`, status: 'authorized', amount: { minor: 1250n, currency: 'USD' }, mcc: '5812', recurring: true, createdAt: at(5).toISOString() }]);
  });

  it('A4: a status the adapter does not know fails the whole read: nothing is yielded, with fixed text', async () => {
    const h = harness();
    const { id, ref } = h.card();
    h.fake.addAuthorization(id, { amount: 1n, at: at(1) });
    h.fake.addAuthorization(id, { amount: 2n, at: at(2), status: 'Reversed' });
    const it = h.adapter.authorizations({ cardRef: ref, from: FROM, to: TO })[Symbol.asyncIterator]();
    const e = await attempt(it.next());
    expect(e).toBeInstanceOf(MemberCardError);
    expect(e).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
  });

  it('A5: a malformed ref or window never reaches the fake; a wallet card, another chapter\'s card and an unknown card are UNKNOWN_CARD', async () => {
    const h = harness();
    const { id, ref } = h.card();
    for (const bad of ['', 'k:', 'k:../x', `${ref}:x`, ` ${ref}`, `k:${h.chapter}:%2e%2e`, `d:${h.chapter}:${id}`]) await expect(read(h.adapter, bad), bad).rejects.toMatchObject({ code: 'UNKNOWN_CARD' });
    await expect(read(h.adapter, ref, 'yesterday', TO)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(read(h.adapter, ref, TO, FROM)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(h.fake.calls).toHaveLength(0);
    const wallet = h.card('Active', 'wallet');
    const foreign = h.card('Active', 'perdiem', h.elsewhere);
    for (const r of [wallet.ref, foreign.ref.replace(h.elsewhere, h.chapter), `k:${h.chapter}:999999`]) await expect(read(h.adapter, r), r).rejects.toMatchObject({ code: 'UNKNOWN_CARD' });
    expect(listCalls(h)).toHaveLength(0);
  });

  it('never returns what the vendor adds (merchant name, location, decline reason)', async () => {
    const h = harness();
    const { id, ref } = h.card();
    h.fake.addAuthorization(id, { amount: 9n, at: at(1), status: 'Declined' });
    const out = await read(h.adapter, ref);
    expect(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toMatch(/Merchant Example|Example City|Insufficient|declineReason/);
  });

  it('fails the whole read, with fixed text, for a row that is another card\'s, has a bad amount, id or date, or a repeated id with another amount', async () => {
    const tampers: Record<string, unknown>[] = [
      { cardId: '1' }, { amount: wire(-5) }, { amount: wire(1.5) }, { amount: '12x' },
      { id: undefined }, { id: null }, { id: true }, { id: 1.5 }, { id: {} }, { id: '' }, { id: 'a/b' },
      { createdAt: 'nope' }, { createdAt: 1_764_547_200_000 }, { createdAt: '2026-12-01' }, { createdAt: '2026-12-01 00:05:00' },
    ];
    for (const tamper of tampers) {
      const bad = harness({ wrap: rewrite('GET', /\/authorizations$/, async (real) => {
        const b = (await real.json()) as { data: Record<string, unknown>[] };
        return json(200, { ...b, data: b.data.map((r) => ({ ...r, ...tamper })) });
      }) });
      const c = bad.card();
      bad.fake.addAuthorization(c.id, { amount: 1n, at: at(1) });
      bad.fake.addAuthorization(c.id, { amount: 2n, at: at(2) });
      await expect(read(bad.adapter, c.ref), JSON.stringify(tamper)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    }
    // a safe integer id as a number is fine, and a repeated id with the SAME row is read once
    const ok = harness({ wrap: rewrite('GET', /\/authorizations$/, async (real) => {
      const b = (await real.json()) as { data: Record<string, unknown>[] };
      return json(200, { ...b, data: [...b.data, b.data[0]!].map((r) => ({ ...r, id: Number(r['id']) })) });
    }) });
    const c = ok.card();
    ok.fake.addAuthorization(c.id, { amount: 1n, at: at(1) });
    expect(await read(ok.adapter, c.ref)).toHaveLength(1);
    // the same id with another amount: no copy is chosen
    const twice = harness({ wrap: rewrite('GET', /\/authorizations$/, async (real) => {
      const b = (await real.json()) as { data: Record<string, unknown>[] };
      return json(200, { ...b, data: [...b.data, { ...b.data[0]!, amount: wire(99) }] });
    }) });
    const t = twice.card();
    twice.fake.addAuthorization(t.id, { amount: 1n, at: at(1) });
    await expect(read(twice.adapter, t.ref)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
  });

  it('maps an outage or a refusal of the list to PROVIDER_UNAVAILABLE with fixed text', async () => {
    const h = harness({ wrap: rewrite('GET', /\/authorizations$/, () => json(503, { message: 'down 4242' })) });
    const { ref } = h.card();
    const e = await attempt(read(h.adapter, ref));
    expect(e).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
  });

  it('B1: a row repeated at the FRONT of a LATER page (offset > 0; a list that shifted) is yielded once, in order, and no row of that page is lost', async () => {
    let first: Record<string, unknown> | undefined;
    const h = harness({ wrap: (real) => async (input, init) => {
      const res = await real(input, init);
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (!url.pathname.endsWith('/authorizations')) return res;
      const b = (await res.json()) as { data: unknown[] };
      if (url.searchParams.get('pagination[offset]') === '0') {
        first = b.data[0] as Record<string, unknown> | undefined;
        return json(200, b);
      }
      if (first === undefined) throw new Error('page 0 gave no first row to repeat');
      return json(200, { ...b, data: [first, ...b.data] });
    } });
    const { id, ref } = h.card();
    for (let m = 0; m < 4; m++) h.fake.addAuthorization(id, { amount: BigInt(m), at: at(m) });
    expect((await read(h.adapter, ref)).map((x) => x.amount.minor)).toEqual([0n, 1n, 2n, 3n]);
    expect(listCalls(h).map((c) => c.query['pagination[offset]'])).toEqual(['0', '2']);
  });

  it('B2: the fake\'s sandbox routes make an Authorized or Declined one, add on increase, and cancel once', async () => {
    const h = harness();
    const { id } = h.card();
    const sandbox = async (path: string, data: object) => {
      const res = await h.fake.fetch(`${BASE}/sandbox/card-authorizations${path}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ data }) });
      return { status: res.status, body: (await res.json()) as { data?: { id: string; status: string; amount: unknown } } };
    };
    const usd = (minor: bigint) => toCents({ minor, currency: 'USD' });
    const made = await sandbox('', { cardId: id, amount: usd(1000n) });
    expect([made.status, made.body.data?.status, made.body.data?.amount]).toEqual([201, 'Authorized', 1000]);
    const declined = await sandbox('', { cardId: id, amount: usd(0n), status: 'Declined' });
    expect([declined.status, declined.body.data?.status, declined.body.data?.amount]).toEqual([201, 'Declined', 0]);
    expect((await sandbox('', { cardId: '999999', amount: usd(1n) })).status).toBe(404);
    const a = made.body.data!.id;
    for (const bad of [{ amount: usd(0n), recurring: false }, { amount: usd(5n) }, { recurring: false }]) expect((await sandbox(`/${a}/increase`, bad)).status, JSON.stringify(bad)).toBe(400);
    expect((await sandbox(`/${declined.body.data!.id}/increase`, { amount: usd(1n), recurring: false })).status).toBe(409);
    const noToken = await h.fake.fetch(`${BASE}/sandbox/card-authorizations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: { cardId: id, amount: usd(1n) } }) });
    expect(noToken.status).toBe(401);
    const up = await sandbox(`/${a}/increase`, { amount: usd(250n), recurring: false });
    expect([up.status, up.body.data?.amount]).toEqual([200, 1250]);
    expect((await sandbox(`/${a}/cancel`, {})).body.data?.status).toBe('Canceled');
    expect([(await sandbox(`/${a}/cancel`, {})).status, (await sandbox(`/${a}/increase`, { amount: usd(1n), recurring: false })).status]).toEqual([409, 409]);
    expect((await sandbox('/999999/cancel', {})).status).toBe(404);
  });
});

describe('CrowdedMemberCards: the details token (T-2280, TST-CRD-002, REQ-CRD-002)', () => {
  const EMBED = /\/contacts\/[^/]+\/embedded-token$/;
  const NOW = new Date('2026-12-30T09:00:00.000Z');
  const withClock = (over: Over = {}) => {
    const h = harness(over);
    return { ...h, adapter: new CrowdedMemberCards({ client: h.client, hmacKey: MAC_KEY, ledger: h.ledger, now: () => NOW }) };
  };
  const ask = (h: Harness, ref: string) => h.adapter.detailsToken(ref, h.owner(ref));
  const answer = (data: unknown) => rewrite('POST', EMBED, () => json(200, { data }));

  it('reads the card, then asks once for a token for that card\'s own contact, and dates the expiry from before the call', async () => {
    const h = withClock({ wrap: answer({ accessToken: 'aaa.bbb.ccc', tokenId: 'tid-1', expiresIn: 90 }) });
    h.card(); // another member's card in the same chapter
    const { id, ref } = h.card();
    h.card();
    expect(await h.adapter.detailsToken(ref, h.owner(ref))).toEqual({ token: 'aaa.bbb.ccc', expiresAt: '2026-12-30T09:01:30.000Z' });
    expect(h.fake.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', `/chapters/${h.chapter}/cards/${id}`],
      ['POST', `/chapters/${h.chapter}/contacts/${h.fake.cardContactOf(id)}/embedded-token`],
    ]);
  });

  it('takes an expiry of exactly an hour', async () => {
    const h = withClock({ wrap: answer({ accessToken: 'aaa.bbb.ccc', expiresIn: 3600 }) });
    expect((await ask(h, h.card().ref)).expiresAt).toBe('2026-12-30T10:00:00.000Z');
  });

  it('asks for no token when the card belongs to another contact than the one the caller is bound to', async () => {
    const h = withClock();
    const mine = h.card().ref;
    const theirs = h.card().ref;
    await expect(h.adapter.detailsToken(theirs, h.owner(mine))).rejects.toMatchObject({ code: 'UNKNOWN_CARD' });
    expect(h.posts()).toEqual([]);
  });

  it('keeps the token out of the key ledger, and nothing of the card, the contact or the token id comes out', async () => {
    const ledger = new InMemoryKeyLedger();
    const put = vi.spyOn(ledger, 'put');
    const claim = vi.spyOn(ledger, 'putIfAbsent');
    const h = withClock({ ledger });
    const { ref } = h.card();
    const text = JSON.stringify(await h.adapter.detailsToken(ref, h.owner(ref)));
    for (const leak of [...LEAKS, 'tokenId']) expect(text).not.toContain(leak);
    expect(put).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it('asks for no token for a wallet or checking card, one that has ended, or one in a status the port does not model', async () => {
    const h = withClock();
    for (const [status, product, code] of [
      ['Active', 'wallet', 'UNKNOWN_CARD'],
      ['Active', 'checking', 'UNKNOWN_CARD'],
      ['ClosedByCustomer', 'perdiem', 'ILLEGAL_TRANSITION'],
      ['Lost', 'perdiem', 'ILLEGAL_TRANSITION'],
      ['Stolen', 'perdiem', 'ILLEGAL_TRANSITION'],
      ['Inactive', 'perdiem', 'PROVIDER_UNAVAILABLE'],
      ['SuspectedFraud', 'perdiem', 'PROVIDER_UNAVAILABLE'],
    ] as const) await expect(ask(h, h.card(status, product).ref), `${status} ${product}`).rejects.toMatchObject({ code });
    expect(h.posts()).toEqual([]);
  });

  it.each([undefined, null, '', '../x', 'a b', 'x'.repeat(65), 7.5, {}])('asks for no token when the card names no usable contact (%j)', async (contactId) => {
    const h = withClock({
      wrap: rewrite('GET', /\/cards\/\d+$/, async (real) => {
        const body = (await real.json()) as { data: Record<string, unknown> };
        return json(200, { data: { ...body.data, contactId } });
      }),
    });
    await expect(ask(h, h.card().ref)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(h.posts()).toEqual([]);
  });

  it.each([
    ['no token', { expiresIn: 60 }],
    ['an empty token', { accessToken: '', expiresIn: 60 }],
    ['a token with markup', { accessToken: 'a"><b', expiresIn: 60 }],
    ['a token of another type', { accessToken: 7, expiresIn: 60 }],
    ['no expiry', { accessToken: 'aaa.bbb.ccc' }],
    ['a past expiry', { accessToken: 'aaa.bbb.ccc', expiresIn: -1 }],
    ['an expiry of zero', { accessToken: 'aaa.bbb.ccc', expiresIn: 0 }],
    ['an expiry in text', { accessToken: 'aaa.bbb.ccc', expiresIn: '60' }],
    ['an expiry past the hour', { accessToken: 'aaa.bbb.ccc', expiresIn: 3601 }],
    ['an expiry no date holds', { accessToken: 'aaa.bbb.ccc', expiresIn: Number.MAX_SAFE_INTEGER }],
    ['not an object', ['aaa.bbb.ccc']],
  ])('does not believe an answer with %s: PROVIDER_UNAVAILABLE with fixed text', async (_what, data) => {
    const h = withClock({ wrap: answer(data) });
    const e = await attempt(ask(h, h.card().ref));
    expect(e).toBeInstanceOf(MemberCardError);
    expect(e).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
  });

  it.each([400, 401, 403, 404, 429, 500])('answers PROVIDER_UNAVAILABLE when the token call answers %i, once, with none of the vendor\'s words', async (status) => {
    const h = withClock({ wrap: rewrite('POST', EMBED, () => json(status, { message: 'contact 0190a0a0 refused' })) });
    const e = await attempt(ask(h, h.card().ref));
    expect(e).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: UNAVAILABLE });
    expect(h.posts()).toHaveLength(1);
  });
});
