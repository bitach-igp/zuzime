// TST-WAL-002, TST-WAL-003 (T-1421, REQ-WAL-002, REQ-WAL-003): a load key reused for another payer, member, amount or method family is
// refused IDEMPOTENCY_CONFLICT in `begin`; a replay of a linked load reads it (`getLoad`) and never calls `createLoad` again.
// Over the funding simulator and CrowdedFunding over FakeCrowded, behind a small wrapping port (spies, an outage, a wrong amount).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrowdedClient, CrowdedFunding, CrowdedMemberAccounts, FakeCrowded, InMemoryKeyLedger } from '@zuz/adapters';
import { money, uuidv7, type Money } from '@zuz/domain';
import { FundingError, FundingSimulator, fixedClock, type FundingPort, type Load as VendorLoad } from '@zuz/ports';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import type { Database } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { Transfer, TransferService } from '../transfers/service.ts';
import { perDiemPayer, type HostedPayer } from './load-payer.ts';
import { LoadService, runLoad, settleKey, type LoadInput } from './loads.ts';
import { PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF } from './member-accounts.ts';

const T = new Date('2026-11-03T10:00:00Z');
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const HOSTED = { payerIp: '203.0.113.7', userConsented: true as const };
let db: TestDatabase;
let app: App;
let mobiles = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => T, flags: new StaticFlags(undefined, { 'wallet.enabled': true }) });
}, 60_000);
afterAll(async () => db.close());

type Rig = Awaited<ReturnType<typeof rig>>;
/** One vendor behind a wrapping port: `createLoad` and `getLoad` are spies, and the next read can fail or answer another amount. */
async function rig(kind: 'sim' | 'crowded') {
  const s = app.services;
  const provider = kind === 'sim' ? 'simulator-funding' : 'crowded';
  const fake = new FakeCrowded({ token: 'tok', now: () => T });
  const chapter = fake.seedChapter();
  const client = new CrowdedClient({ baseUrl: 'https://sandbox.fake.invalid/api/v1', token: 'tok', fetch: fake.fetch });
  const members = new CrowdedMemberAccounts({ client, chapterId: chapter, hmacKey: MAC_KEY, now: () => T });
  const refs = new Map<string, string>();
  const contactOf = async (id: string) => refs.get(id) ?? (refs.set(id, (await members.ensureAccount({ partyId: id, firstName: 'Payer', lastName: 'Test', email: `${id}@example.test`, mobile: `+1415555${String(3000 + mobiles++)}` }, `ensure-${id}`)).contactRef), refs.get(id)!);
  const crowded = (ledger = new InMemoryKeyLedger()) => new CrowdedFunding({ client, chapterId: chapter, hmacKey: MAC_KEY, achHoldDays: 3, redirectHosts: ['app.example'], contactOf, ledger, now: () => T });
  const inner: FundingPort & { payHosted?: FundingSimulator['payHosted'] } = kind === 'sim' ? new FundingSimulator(fixedClock(T.toISOString())) : crowded();
  const hooks = { outage: 0, amount: undefined as Money | undefined };
  const wrap = (v: FundingPort) => ({
    createLoad: vi.fn((i: Parameters<FundingPort['createLoad']>[0], k: string) => v.createLoad(i, k)),
    getLoad: vi.fn(async (id: string): Promise<VendorLoad> => {
      if (hooks.outage > 0) {
        hooks.outage -= 1;
        throw new FundingError('PROVIDER_UNAVAILABLE', 'down');
      }
      const l = await v.getLoad(id);
      return hooks.amount ? { ...l, amount: hooks.amount } : l;
    }),
    refund: (i: Parameters<FundingPort['refund']>[0], k: string) => v.refund(i, k),
    getRefund: (id: string) => v.getRefund(id),
    parseWebhook: (h: Record<string, string>, b: string) => v.parseWebhook(h, b),
  });
  const port = wrap(inner);
  const svcOver = (transfers: TransferService, p: FundingPort = port) => new LoadService({ db, port: p, ledger: s.ledger, accounts: s.accounts, transfers, memberships: s.memberships, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), provider });
  const svc = svcOver(s.transfers);
  const member = async () => {
    const party = uuidv7(T);
    await s.accounts.provisionMember(party);
    await linkRef(db, { entityType: 'funding_contact', entityId: party, provider, externalId: kind === 'sim' ? `c:${party}` : await contactOf(party) });
    return party;
  };
  const input = (party: string, over: Partial<LoadInput> = {}): LoadInput => ({ payerPartyId: party, memberPartyId: party, method: 'hosted', amount: money(10_000n, 'USD'), ...over });
  /** The first hosted load, made as webhooks/crowded.test.ts `startLoad` makes it: begin, submit, the vendor's create with `hosted`, link. */
  const start = async (key: string, party?: string) => {
    const p = party ?? (await member());
    const i = input(p);
    const t = await svc.submit(await svc.begin(i, key, T), T);
    const load = await inner.createLoad({ customerId: p, method: 'hosted', amount: i.amount, hosted: HOSTED }, key);
    await svc.link(t, load);
    return { party: p, input: i, t, load };
  };
  const pay = (l: VendorLoad) => (kind === 'sim' ? inner.payHosted!(l.loadId, 'card') : fake.payIntent(`${chapter}:-:${l.loadId.split(':')[2]}`, 'card'));
  const count = async (sql: string) => Number((await db.query<{ n: string }>(sql)).rows[0]!.n);
  const state = async (id: string) => (await s.transfers.get(id))!;
  const journals = (key: string) => count(`select count(*) as n from ledger.journal where idempotency_key = '${settleKey(key)}'`);
  return { kind, s, svc, svcOver, port, inner, fake, hooks, wrap, crowded, member, input, start, pay, count, state, journals, run: (i: LoadInput, key: string) => runLoad(svc, i, key, T) };
}

describe.each(['sim', 'crowded'] as const)('a linked load asked again reads, never re-pulls (T-1421, %s)', (kind) => {
  let r: Rig;
  beforeAll(async () => {
    r = await rig(kind);
  }, 30_000);

  it('R1: the replay answers the same transfer, still awaiting the payer, with one getLoad and no createLoad', async () => {
    const l = await r.start(`rp-r1-${kind}`);
    const calls = r.fake.calls.length;
    const run = await r.run(l.input, `rp-r1-${kind}`);
    expect(run).toMatchObject({ replayed: true, awaiting: 'action', transfer: { id: l.t.id, state: 'submitted' } });
    expect(r.port.createLoad).not.toHaveBeenCalled();
    expect(r.port.getLoad).toHaveBeenCalledTimes(1);
    if (kind === 'crowded') {
      const made = r.fake.calls.slice(calls);
      expect(made.map((c) => `${c.method} ${c.path}`).every((c) => /^GET .*\/intents\/[^/]+$/.test(c))).toBe(true);
      expect(made.length).toBeGreaterThan(0);
    }
  });

  it('R2: a load the vendor has since settled settles the transfer once; a second replay is answered from it', async () => {
    const l = await r.start(`rp-r2-${kind}`);
    r.pay(l.load);
    expect((await r.run(l.input, `rp-r2-${kind}`)).transfer).toMatchObject({ id: l.t.id, state: 'settled' });
    expect(await r.journals(`rp-r2-${kind}`)).toBe(1);
    expect((await r.run(l.input, `rp-r2-${kind}`)).transfer.state).toBe('settled');
    expect(await r.journals(`rp-r2-${kind}`)).toBe(1);
    expect(r.port.createLoad).not.toHaveBeenCalled();
  });

  it('R3: an outage on the read answers PROVIDER_UNAVAILABLE and leaves the transfer; the next replay succeeds from the read', async () => {
    const l = await r.start(`rp-r3-${kind}`);
    r.hooks.outage = 1;
    await expect(r.run(l.input, `rp-r3-${kind}`)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await r.state(l.t.id)).state).toBe('submitted');
    expect(r.port.createLoad).not.toHaveBeenCalled();
    expect(await r.run(l.input, `rp-r3-${kind}`)).toMatchObject({ awaiting: 'action', transfer: { id: l.t.id } });
  });

  it('R5: a read load with another amount is refused VALIDATION_FAILED, no journal, the transfer unchanged', async () => {
    const l = await r.start(`rp-r5-${kind}`);
    r.pay(l.load);
    r.hooks.amount = money(5_000n, 'USD');
    await expect(r.run(l.input, `rp-r5-${kind}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    r.hooks.amount = undefined;
    expect(r.port.createLoad).not.toHaveBeenCalled();
    expect(await r.journals(`rp-r5-${kind}`)).toBe(0);
    expect((await r.state(l.t.id)).state).toBe('submitted');
  });

  it.runIf(kind === 'crowded')('R4: a vendor that does not know the linked load answers 409, with no pull, no request, no case', async () => {
    const l = await r.start(`rp-r4-${kind}`);
    const restarted = r.wrap(r.crowded());
    const svc2 = r.svcOver(r.s.transfers, restarted);
    const calls = r.fake.calls.length;
    const cases = await r.count('select count(*) as n from ops.case');
    await expect(runLoad(svc2, l.input, `rp-r4-${kind}`, T)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(restarted.createLoad).not.toHaveBeenCalled();
    expect(r.fake.calls.length).toBe(calls);
    expect((await r.state(l.t.id)).state).toBe('submitted');
    expect(await r.count('select count(*) as n from ops.case')).toBe(cases);
  });
});

describe.each(['sim', 'crowded'] as const)('R6: a key reused for another load is refused before anything moves (%s)', (kind) => {
  let r: Rig;
  let m: Awaited<ReturnType<Rig['start']>>;
  const KEY = `rp-r6-${kind}-0001`;
  const transfers = () => r.count('select count(*) as n from ops.transfer');
  const journalsAll = () => r.count('select count(*) as n from ledger.journal');
  beforeAll(async () => {
    r = await rig(kind);
    if (kind === 'sim') {
      const party = await r.member();
      const i = r.input(party, { method: 'card', paymentMethodId: 'pm_ok' });
      const run = await r.run(i, KEY);
      m = { party, input: i, t: run.transfer, load: undefined as unknown as VendorLoad };
      expect(run.transfer.state).toBe('settled');
    } else {
      m = await r.start(KEY);
    }
    r.port.createLoad.mockClear();
    r.port.getLoad.mockClear();
  }, 30_000);

  /** The refusal is a 409 that names nothing of M's load, and nothing moved: no vendor call, no transfer, no journal, M's transfer as it was. */
  const refused = async (i: LoadInput, key = KEY, svc: LoadService = r.svc) => {
    const [tn, jn, before] = [await transfers(), await journalsAll(), await r.state(m.t.id)];
    const e = await runLoad(svc, i, key, T).then(() => undefined, (x: unknown) => x as { code: string; message: string });
    expect(e).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT', message: 'This Idempotency-Key already names another load', extra: {} });
    expect((e as unknown as { extra: unknown }).extra).toStrictEqual({});
    expect(JSON.stringify(e)).not.toContain(m.t.id);
    expect(r.port.createLoad).not.toHaveBeenCalled();
    expect(r.port.getLoad).not.toHaveBeenCalled();
    expect(await transfers()).toBe(tn);
    expect(await journalsAll()).toBe(jn);
    expect(await r.state(m.t.id)).toEqual(before);
  };

  it('(a) the same payer with another amount', () => refused({ ...m.input, amount: money(12_000n, 'USD') }));
  it('(b) another member, as payer, with their own purse', async () => refused(r.input(await r.member(), { method: m.input.method, ...(m.input.paymentMethodId ? { paymentMethodId: 'pm_ok' } : {}) })));
  it('(c) the same payer for another member', async () => refused({ ...m.input, memberPartyId: await r.member() }));
  it('(d) another method family', async () => {
    await refused({ ...m.input, method: kind === 'sim' ? 'ach' : 'card', paymentMethodId: 'pm_bank' });
    if (kind === 'sim') await refused({ ...m.input, method: 'hosted' });
  });

  it.runIf(kind === 'sim')('(e) an unlinked submitted transfer, under its key, with another amount', async () => {
    const party = await r.member();
    const i = r.input(party, { method: 'card', paymentMethodId: 'pm_outage' });
    await expect(r.run(i, 'rp-r6-e-0001')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const t = (await r.s.transfers.byKey('rp-r6-e-0001'))!;
    expect(t.state).toBe('submitted');
    r.port.createLoad.mockClear();
    const tn = await transfers();
    await expect(r.run({ ...i, amount: money(1_000n, 'USD') }, 'rp-r6-e-0001')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(r.port.createLoad).not.toHaveBeenCalled();
    expect(await transfers()).toBe(tn);
  });

  describe.runIf(kind === 'sim')('(f) the create race: the loser is handed the winner\'s transfer', () => {
    /** A TransferService whose FIRST `byKey` answers nothing (the read that lost the race); everything else, `create` included, runs on the real instance. */
    const racing = (): TransferService => {
      let first = true;
      return new Proxy(r.s.transfers, {
        get: (target, prop) => {
          if (prop === 'byKey') return async (k: string) => (first ? ((first = false), undefined) : target.byKey(k));
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    };
    const family = (t: Transfer) => getMarker(db, 'load_method_family', t.id);

    it('(f) N loses the race and is refused; no second pull; M\'s transfer is unchanged', async () => {
      const mi = r.input(await r.member(), { method: 'card', paymentMethodId: 'pm_ok' });
      const run = await r.run(mi, 'rp-r6-f-0001');
      expect(r.port.createLoad).toHaveBeenCalledTimes(1);
      const before = await r.state(run.transfer.id);
      const n = r.input(await r.member(), { method: 'card', paymentMethodId: 'pm_ok' });
      await expect(runLoad(r.svcOver(racing()), n, 'rp-r6-f-0001', T)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(r.port.createLoad).toHaveBeenCalledTimes(1);
      expect(await r.state(run.transfer.id)).toEqual(before);
    });

    it('(f2) a refused request never writes the family: N by ACH loses the race, M by card still passes (marker written first)', async () => {
      const mi = r.input(await r.member(), { method: 'card', paymentMethodId: 'pm_ok' });
      const run = await r.run(mi, 'rp-r6-f2-0001');
      const n = r.input(await r.member(), { method: 'ach', paymentMethodId: 'pm_bank' });
      await expect(runLoad(r.svcOver(racing()), n, 'rp-r6-f2-0001', T)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await family(run.transfer)).toBe('card');
      expect((await r.run(mi, 'rp-r6-f2-0001')).transfer).toMatchObject({ id: run.transfer.id, state: 'settled' });
    });

    it('(f2) the same with M\'s transfer made under K with no marker yet: N leaves it unmarked, then M by card completes it', async () => {
      const party = await r.member();
      const mi = r.input(party, { method: 'card', paymentMethodId: 'pm_ok' });
      const made = await r.s.transfers.create({ idempotencyKey: 'rp-r6-f2-0002', kind: 'load', fromPartyId: party, toPartyId: party, amount: mi.amount }, T);
      const n = r.input(await r.member(), { method: 'ach', paymentMethodId: 'pm_bank' });
      await expect(runLoad(r.svcOver(racing()), n, 'rp-r6-f2-0002', T)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
      expect(await family(made)).toBeUndefined();
      expect((await r.run(mi, 'rp-r6-f2-0002')).transfer).toMatchObject({ id: made.id, state: 'settled' });
      expect(await family(made)).toBe('card');
    });
  });
});

describe('the enrolment a key was begun with (T-1780): a replay names it or none', () => {
  // Its own key space: each rig's simulator counts its load ids from one.
  const PROVIDER = 'simulator-enrolment';
  const CONFLICT = { code: 'IDEMPOTENCY_CONFLICT', message: 'This Idempotency-Key already names another load' };
  const PIN = 'load_hosted_enrolment';
  let r: Rig;
  let n = 0;
  beforeAll(async () => {
    r = await rig('sim');
  }, 30_000);
  beforeEach(() => {
    r.port.createLoad.mockClear();
    r.port.getLoad.mockClear();
  });

  /** A payer enrolled, with an owner and an account, at two institutions. */
  const payer = async () => {
    const party = await r.member();
    const enrol = async () => {
      const [inst, id, owner] = [uuidv7(T), uuidv7(T), `o:pin${n}:ct_${n}`];
      await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'US')`, [inst]);
      await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, party]);
      await linkRef(db, { entityType: PERDIEM_OWNER_REF, entityId: id, provider: PROVIDER, externalId: owner });
      await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider: PROVIDER, externalId: `d:pin${n}:ac_${n++}` });
      return { id, owner };
    };
    return { party, a: await enrol(), b: await enrol() };
  };
  const source = (): HostedPayer => perDiemPayer({ db, provider: PROVIDER, homeOf: async () => 'home' });
  const service = (hostedPayer: HostedPayer = source(), over: Database = db) =>
    new LoadService({ db: over, port: r.port, ledger: r.s.ledger, accounts: r.s.accounts, transfers: r.s.transfers, memberships: r.s.memberships, flags: new StaticFlags(undefined, { 'wallet.enabled': true, 'funding.ach': true }), provider: PROVIDER, hostedPayer });
  const ask = (svc: LoadService, party: string, key: string, enrolmentId?: string) =>
    svc.request(party, { memberPartyId: party, amount: { minor: '10000', currency: 'USD' }, method: 'hosted', consent: true, ...(enrolmentId ? { enrolmentId } : {}) }, key, T, { payerIp: HOSTED.payerIp });
  const pinOf = async (key: string) => getMarker(db, PIN, (await r.s.transfers.byKey(key))!.id);

  it('the same id and none replay one load; the other id, or an unknown one, is one 409 and the pin stays', async () => {
    const p = await payer();
    const key = 'rp-pin-replay-1';
    const first = await ask(service(), p.party, key, p.b.id);
    expect(await ask(service(), p.party, key, p.b.id)).toEqual(first);
    expect(await ask(service(), p.party, key)).toEqual(first);
    r.port.getLoad.mockClear();
    const before = await r.state(first.id);
    const refusals: unknown[] = [];
    for (const id of [p.a.id, uuidv7(T), (await payer()).a.id]) refusals.push(await ask(service(), p.party, key, id).then(() => undefined, (e: { code: string; message: string; extra: unknown }) => ({ code: e.code, message: e.message, extra: e.extra })));
    expect(refusals).toStrictEqual([1, 2, 3].map(() => ({ ...CONFLICT, extra: {} })));
    expect(r.port.createLoad).toHaveBeenCalledTimes(1);
    expect(r.port.createLoad.mock.calls[0]![0]).toMatchObject({ customerId: p.b.owner });
    expect(r.port.getLoad).not.toHaveBeenCalled();
    expect(await r.state(first.id)).toEqual(before);
    expect(await pinOf(key)).toBe(p.b.id);
  });

  it('a load that has ended answers its own id and refuses the other', async () => {
    const p = await payer();
    const key = 'rp-pin-ended-1';
    const { id } = await ask(service(), p.party, key, p.a.id);
    r.inner.payHosted!((await service().vendorLoadOf(id))!, 'card');
    expect(await ask(service(), p.party, key, p.a.id)).toMatchObject({ id, state: 'settled' });
    await expect(ask(service(), p.party, key, p.b.id)).rejects.toMatchObject(CONFLICT);
    expect(await ask(service(), p.party, key, p.a.id)).toMatchObject({ id, state: 'settled' });
    expect(await r.journals(key)).toBe(1);
  });

  it('an enrolment closed after its load began still replays, by its id and by none', async () => {
    const p = await payer();
    const key = 'rp-pin-closed-1';
    const first = await ask(service(), p.party, key, p.a.id);
    await db.query(`update org.member set status = 'removed' where id = $1`, [p.a.id]);
    expect(await ask(service(), p.party, key, p.a.id)).toEqual(first);
    expect(await ask(service(), p.party, key)).toEqual(first);
    expect(r.port.createLoad).toHaveBeenCalledTimes(1);
    await expect(ask(service(), p.party, 'rp-pin-closed-2', p.a.id)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', extra: { field: 'enrolmentId' } });
  });

  it('a load made with no pin takes the first id that repeats it, another id is a 409, and nothing is sent twice (T-2159)', async () => {
    const p = await payer();
    const key = 'rp-pin-late-1';
    // Made and sent without a payer source, as before enrolments: a contact pays, and nothing is pinned.
    const unpinned = new LoadService({ db, port: r.port, ledger: r.s.ledger, accounts: r.s.accounts, transfers: r.s.transfers, memberships: r.s.memberships, flags: new StaticFlags(undefined, { 'wallet.enabled': true }), provider: PROVIDER });
    const input: LoadInput = { payerPartyId: p.party, memberPartyId: p.party, method: 'hosted', amount: money(10_000n, 'USD'), hosted: HOSTED };
    await linkRef(db, { entityType: 'funding_account', entityId: p.party, provider: PROVIDER, externalId: `a:${p.party}` });
    await linkRef(db, { entityType: 'funding_contact', entityId: p.party, provider: PROVIDER, externalId: `c:${p.party}` });
    const first = await runLoad(unpinned, input, key, T);
    expect(await pinOf(key)).toBeUndefined();
    const replay = await ask(service(), p.party, key, p.a.id);
    expect(replay.id).toBe(first.transfer.id);
    expect(await pinOf(key)).toBe(p.a.id);
    await expect(ask(service(), p.party, key, p.b.id)).rejects.toMatchObject(CONFLICT);
    expect(await ask(service(), p.party, key, p.a.id)).toEqual(replay);
    expect(await pinOf(key)).toBe(p.a.id);
    expect(r.port.createLoad).toHaveBeenCalledTimes(1);
  });

  // Both requests are admitted before either pins, and then each side in turn pins first.
  it.each(['a', 'b'] as const)('two requests at once with one key and different ids: one load, one 409, one provider call (%s pins first)', async (wins) => {
    const p = await payer();
    const key = `rp-pin-race-${wins}`;
    const loses = wins === 'a' ? 'b' : 'a';
    let arrived = 0;
    let open!: () => void;
    const both = new Promise<void>((done) => (open = done));
    let pinned!: () => void;
    const winnerPinned = new Promise<void>((done) => (pinned = done));
    /** The database as one request sees it: it waits before its pin until the other is there too, and the loser until the winner has pinned. */
    const side = (who: 'a' | 'b'): Database => ({
      transaction: (fn) => db.transaction(fn),
      query: async (sql, params) => {
        if (!sql.startsWith('insert into ops.workflow_marker') || params?.[0] !== PIN) return db.query(sql, params);
        if (++arrived === 2) open();
        await both;
        if (who === loses) await winnerPinned;
        const out = await db.query(sql, params);
        if (who === wins) pinned();
        return out as never;
      },
    });
    const run = (who: 'a' | 'b') => ask(service(source(), side(who)), p.party, key, p[who].id);
    const [won, lost] = await Promise.allSettled([run(wins), run(loses)]);
    expect(won).toMatchObject({ status: 'fulfilled', value: { state: 'requires_action' } });
    expect(lost).toMatchObject({ status: 'rejected', reason: CONFLICT });
    expect(r.port.createLoad).toHaveBeenCalledTimes(1);
    expect(r.port.createLoad.mock.calls[0]![0]).toMatchObject({ customerId: p[wins].owner });
    expect(await pinOf(key)).toBe(p[wins].id);
    expect(await r.count(`select count(*) as n from ops.transfer where from_party_id = '${p.party}'`)).toBe(1);
  });
});
