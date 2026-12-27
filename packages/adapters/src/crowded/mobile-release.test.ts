// Releasing a mobile that a refused open left claimed (T-2051, REQ-INS-022, REQ-PAY-001), on both Crowded account adapters. The ledger
// behaves as the database one does: nothing is updated or deleted. All names are made up; nothing here calls Crowded.
import { describe, expect, it } from 'vitest';
import { CrowdedClient } from './client.ts';
import { FakeCrowded } from './fake-crowded.ts';
import type { KeyLedger } from './institution-banking.ts';
import { CrowdedMemberAccounts } from './member-accounts.ts';
import { CrowdedPerDiemAccounts } from './per-diem-accounts.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const M1 = '+14155550123';
const M2 = '+14155550199';

function firstWrite() {
  const rows = new Map<string, { body: string; result: string }>();
  const putIfAbsent: NonNullable<KeyLedger['putIfAbsent']> = async (k, e) => {
    if (rows.has(k)) return false;
    rows.set(k, { body: e.body, result: JSON.stringify(e.result) });
    return true;
  };
  const ledger: KeyLedger = {
    get: async (k) => {
      const row = rows.get(k);
      return row ? { body: row.body, result: JSON.parse(row.result) as unknown } : undefined;
    },
    put: async (k, e) => {
      if (!(await putIfAbsent(k, e)) && rows.get(k)!.body !== e.body) throw new Error('conflict');
    },
    putIfAbsent,
  };
  return { ledger, rows };
}

type Fetch = typeof globalThis.fetch;
/** Stands in for the vendor on one request, or passes it on. */
type Hook = (method: string, url: string, send: () => Promise<Response>) => Promise<Response>;
const refuse422: Hook = async (m, u, send) => (m === 'POST' && u.endsWith('/contacts') ? new Response('{"message":"no"}', { status: 422 }) : send());
const down: Hook = async () => new Response('{"message":"down"}', { status: 503 });
const listsNobody: Hook = async (m, u, send) => (m === 'GET' && u.includes('/contacts?') ? new Response('{"data":[],"meta":{}}', { status: 200 }) : send());

/** The vendor's contact, read by its id, carries this first name instead of the one sent. */
const readsBack = (firstName: string): Hook => async (m, u, send) => {
  const res = await send();
  if (m !== 'GET' || !/\/contacts\/\d+$/.test(u)) return res;
  const body = (await res.json()) as { data: Record<string, unknown> };
  return new Response(JSON.stringify({ ...body, data: { ...body.data, firstName } }), { status: res.status });
};
/** The first contact search lists nobody; later ones ask the vendor. */
function missesFirstSearch(): Hook {
  let missed = false;
  return async (m, u, send) => {
    if (missed || m !== 'GET' || !u.includes('/contacts?')) return send();
    missed = true;
    return listsNobody(m, u, send);
  };
}

/** Holds the contact create, before the vendor gets it or before its answer comes back, until `go`. */
function hold(when: 'request' | 'answer') {
  let go!: () => void;
  let arrived!: () => void;
  const open = new Promise<void>((r) => (go = r));
  const held = new Promise<void>((r) => (arrived = r));
  const hook: Hook = async (m, u, send) => {
    if (m !== 'POST' || !u.endsWith('/contacts')) return send();
    const early = when === 'answer' ? await send() : undefined;
    arrived();
    await open;
    return early ?? send();
  };
  return { hook, held, go };
}

interface Port {
  /** `who` names both the party (or enrolment) and, unless `as` says otherwise, the owner's email. */
  open(who: string, mobile: string, as?: string): Promise<unknown>;
  release(who: string, mobile: string): Promise<{ released: boolean }>;
}

let seq = 0;
function world(kind: 'wallet' | 'perdiem') {
  const fake = new FakeCrowded({ token: TOKEN });
  const chapterId = fake.seedChapter('Home');
  const store = firstWrite();
  const make = (hook?: Hook): Port => {
    const fetch: Fetch = hook ? (((url: string, init?: RequestInit) => hook(init?.method ?? 'GET', String(url), () => fake.fetch(url, init))) as Fetch) : fake.fetch;
    const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch });
    const owner = (who: string) => ({ firstName: 'Sarah', lastName: 'Cohen', email: `${who}@example.test` });
    if (kind === 'wallet') {
      const a = new CrowdedMemberAccounts({ client, chapterId, hmacKey: MAC_KEY, ledger: store.ledger });
      return {
        open: (who, mobile, as = who) => a.ensureAccount({ partyId: who, ...owner(as), mobile }, `ensure-key-${++seq}`),
        release: (who, mobile) => a.releaseMobile({ partyId: who, mobile }),
      };
    }
    const a = new CrowdedPerDiemAccounts({ client, hmacKey: MAC_KEY, ledger: store.ledger });
    return {
      open: (who, mobile, as = who) => a.openAccount({ subjectId: who, homeRef: `h:${chapterId}`, owner: { ...owner(as), mobile } }, `open-key-${++seq}`),
      release: (who, mobile) => a.releaseMobile({ subjectId: who, homeRef: `h:${chapterId}`, mobile }),
    };
  };
  /** A holds M1, and the vendor holds no contact for it. */
  const refused = async () => expect(make(refuse422).open('a', M1)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  return { fake, store, make, refused };
}

const TAKEN = { code: 'DUPLICATE_MOBILE' };

describe.each(['wallet', 'perdiem'] as const)('releasing a claimed mobile, %s accounts (T-2051)', (kind) => {
  it('R1 a released mobile goes to another, by new entries only, and the former holder is then refused', async () => {
    const w = world(kind);
    const p = w.make();
    await w.refused();
    await expect(p.open('b', M1)).rejects.toMatchObject(TAKEN);
    const before = [...w.store.rows];
    expect(await p.release('a', M1)).toEqual({ released: true });
    await expect(p.open('b', M1)).resolves.toMatchObject({ status: 'open' });
    await expect(p.open('a', M1)).rejects.toMatchObject(TAKEN);
    for (const [k, v] of before) expect(w.store.rows.get(k), k).toBe(v);
    expect([...w.store.rows].join()).not.toContain(M1.slice(1));
  });

  it('R2 only the holder of the mobile is released, once', async () => {
    const w = world(kind);
    const p = w.make();
    expect(await p.release('a', M1)).toEqual({ released: false });
    await w.refused();
    expect(await p.release('b', M1)).toEqual({ released: false });
    expect(await p.release('a', M1)).toEqual({ released: true });
    expect(await p.release('a', M1)).toEqual({ released: false });
    // Claimed again and released again: a second turn of the same chain.
    await expect(w.make(refuse422).open('b', M1)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await p.release('b', M1)).toEqual({ released: true });
    await expect(p.open('c', M1)).resolves.toMatchObject({ status: 'open' });
  });

  it('R3 a bound holder keeps the bound mobile, also where the vendor search misses it, and gives up another one', async () => {
    const w = world(kind);
    const p = w.make();
    await w.refused();
    await p.open('a', M2);
    await expect(p.release('a', M2)).rejects.toMatchObject(TAKEN);
    await expect(w.make(listsNobody).release('a', M2)).rejects.toMatchObject(TAKEN);
    await expect(p.open('b', M2)).rejects.toMatchObject(TAKEN);
    expect(await p.release('a', M1)).toEqual({ released: true });
    await expect(p.open('b', M1)).resolves.toMatchObject({ status: 'open' });
  });

  it('R4 refused while the vendor holds a contact with the mobile, or cannot be asked', async () => {
    const w = world(kind);
    const lost: Hook = async (m, u, send) => {
      const res = await send();
      return m === 'POST' && u.endsWith('/contacts') ? down(m, u, send) : res;
    };
    await expect(w.make(lost).open('a', M1)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const rows = w.store.rows.size;
    await expect(w.make().release('a', M1)).rejects.toMatchObject(TAKEN);
    await expect(w.make(down).release('a', M1)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(w.store.rows.size).toBe(rows);
    await expect(w.make().open('a', M1)).resolves.toMatchObject({ status: 'open' });
  });

  it('R5 released while the holder request has not reached the vendor: the next holder is bound, the former one is not', async () => {
    const w = world(kind);
    const slow = hold('request');
    const former = w.make(slow.hook).open('a', M1).then(() => 'bound', (e: { code: string }) => e.code);
    await slow.held;
    expect(await w.make().release('a', M1)).toEqual({ released: true });
    await expect(w.make().open('b', M1)).resolves.toMatchObject({ status: 'open' });
    slow.go();
    expect(await former).toBe('DUPLICATE_MOBILE');
    expect([w.fake.count('contacts'), w.fake.count(kind === 'wallet' ? 'accounts' : 'perdiem')]).toEqual([1, 1]);
  });

  it('R6 released after the vendor made the former holder contact: the next holder does not take it over', async () => {
    const w = world(kind);
    const slow = hold('answer');
    const former = w.make(slow.hook).open('a', M1);
    await slow.held;
    // The release asked the vendor before the contact was there.
    expect(await w.make(listsNobody).release('a', M1)).toEqual({ released: true });
    await expect(w.make().open('b', M1)).rejects.toMatchObject(TAKEN);
    slow.go();
    await expect(former).resolves.toMatchObject({ status: 'open' });
    // The turn is the refused caller's now: it is not released either while the vendor holds the contact.
    expect(await w.make().release('a', M1)).toEqual({ released: false });
    await expect(w.make().release('b', M1)).rejects.toMatchObject(TAKEN);
    expect(w.fake.count('contacts')).toBe(1);
  });

  it('R7 two with the same owner details and one contact: one of them is bound', async () => {
    const w = world(kind);
    const slow = hold('answer');
    const former = w.make(slow.hook).open('a', M1, 'same').then(() => 'bound', (e: { code: string }) => e.code);
    await slow.held;
    await w.make(listsNobody).release('a', M1);
    await expect(w.make().open('b', M1, 'same')).resolves.toMatchObject({ status: 'open' });
    slow.go();
    expect(await former).toBe('DUPLICATE_MOBILE');
  });

  it('R8 two claims after one release, at once: one is bound', async () => {
    const w = world(kind);
    await w.refused();
    await w.make().release('a', M1);
    const settled = await Promise.allSettled([w.make().open('b', M1), w.make().open('c', M1)]);
    expect(settled.map((s) => s.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(settled.find((s) => s.status === 'rejected')).toMatchObject({ reason: TAKEN });
    expect(w.fake.count('contacts')).toBe(1);
  });

  it('R9 a contact this call created is the caller\'s: its details are not compared (T-2068)', async () => {
    const w = world(kind);
    await w.refused();
    await w.make().release('a', M1);
    await expect(w.make(readsBack('Sarah ')).open('b', M1)).resolves.toMatchObject({ status: 'open' });
    expect(w.fake.count('contacts')).toBe(1);
  });

  it('R10 a contact adopted after a failed entry is still compared (T-2068)', async () => {
    const w = world(kind);
    const slow = hold('answer');
    const former = w.make(slow.hook).open('a', M1);
    await slow.held;
    await w.make(listsNobody).release('a', M1);
    // The first search misses the contact, so this call sends a create, gets a failed entry with no id and finds the contact again.
    await expect(w.make(missesFirstSearch()).open('b', M1)).rejects.toMatchObject(TAKEN);
    slow.go();
    await expect(former).resolves.toMatchObject({ status: 'open' });
    expect(w.fake.count('contacts')).toBe(1);
  });

  it('R11 a failed entry that carries an id is compared, and another caller is refused (T-2068)', async () => {
    const w = world(kind);
    const slow = hold('answer');
    const former = w.make(slow.hook).open('a', M1);
    await slow.held;
    await w.make(listsNobody).release('a', M1);
    const miss = missesFirstSearch();
    const failedWithId: Hook = async (m, u, send) => {
      if (m !== 'POST' || !u.endsWith('/contacts')) return miss(m, u, send);
      const res = await send();
      const body = (await res.json()) as { data: Record<string, unknown>[] };
      expect(body.data[0]).toMatchObject({ status: 'Failed' });
      return new Response(JSON.stringify({ ...body, data: [{ ...body.data[0], id: w.fake.contactId(M1) }] }), { status: res.status });
    };
    await expect(w.make(failedWithId).open('b', M1)).rejects.toMatchObject(TAKEN);
    slow.go();
    await expect(former).resolves.toMatchObject({ status: 'open' });
    expect(w.fake.count('contacts')).toBe(1);
  });
});
