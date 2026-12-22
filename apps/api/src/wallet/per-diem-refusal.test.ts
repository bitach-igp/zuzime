// A refused per-diem leg through the leg driver and the move workflow (T-1909, TST-PAY-001): the real Crowded per-diem adapter over
// FakeCrowded, on the database key ledger (PGlite), with an injected clock. A leg is failed, and compensated, only on a final refusal.
// Names are made up; money asserts compare bigint.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookWireKey, CrowdedClient, CrowdedPerDiemAccounts, FakeCrowded } from '@zuz/adapters';
import { money, uuidv7 } from '@zuz/domain';
import { StaticFlags } from '../billing/capabilities.ts';
import { PostgresVendorKeyLedger } from '../institutions/crowded-keys.ts';
import { linkRef } from '../ops/external-ref.ts';
import { getMarker } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { TransferService } from '../transfers/service.ts';
import { PERDIEM_ACCOUNT_REF } from './member-accounts.ts';
import { legMemo, PerDiemLeg, REJECTION_MARKER } from './per-diem-leg.ts';
import { legKey, runPerDiemMove, stuckCaseKey, type MoveLeg, type PerDiemMoveDeps } from './per-diem-move.ts';

const NOW = new Date('2026-12-07T09:00:00Z');
const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const WINDOW = 10 * 60_000;
const usd = (minor: bigint) => money(minor, 'USD');
const wire = (key: string) => bookWireKey('perdiem:move:', key);

let db: TestDatabase;
// The ledger has a database of its own: PGlite runs one transaction at a time, and the leg claim holds it for the whole bank call.
let keys: TestDatabase;
beforeAll(async () => {
  [db, keys] = await Promise.all([createTestDatabase(), createTestDatabase()]);
}, 60_000);
afterAll(() => Promise.all([db.close(), keys.close()]));

let n = 0;

/** An institution on its own fake, a sender holding $100.00 and a recipient. `loseNext` gives up on the next book request with that memo. */
async function world() {
  const k = ++n;
  const provider = `refusal${k}`;
  const clock = { t: NOW };
  const fake = new FakeCrowded({ token: TOKEN, now: () => clock.t });
  const chapter = fake.seedChapter('Home');
  fake.fund(chapter, 100_000n);
  let lose: string | undefined;
  let lost: Parameters<typeof globalThis.fetch> | undefined;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (lose !== undefined && init?.method === 'POST' && typeof init.body === 'string' && init.body.includes(`"description":"${lose}"`)) {
      lose = undefined;
      lost = [input, { ...init, signal: null }];
      throw new TypeError('the connection was lost');
    }
    return fake.fetch(input, init);
  };
  const port = new CrowdedPerDiemAccounts({ client: new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch }), hmacKey: 'test-only-mac-key-not-a-secret-0123456789', ledger: new PostgresVendorKeyLedger(keys, provider), now: () => clock.t });
  const home = `h:${chapter}`;
  const inst = uuidv7(NOW);
  await db.query(`insert into org.institution (id, name, market) values ($1, 'Yeshivat Example', 'IL')`, [inst]);
  const enrol = async (i: number) => {
    const id = uuidv7(NOW);
    const party = uuidv7(NOW);
    await db.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [id, inst, party]);
    const opened = await port.openAccount({ subjectId: id, homeRef: home, owner: { firstName: 'Dovid', lastName: 'Levi', email: `s${i}@example.test`, mobile: `+1415555${1000 + i}` } }, `open-${id}`);
    if (!('accountRef' in opened)) throw new Error('no account');
    await linkRef(db, { entityType: PERDIEM_ACCOUNT_REF, entityId: id, provider, externalId: opened.accountRef });
    return { id, party, account: opened.accountRef };
  };
  const sender = await enrol(1);
  const recipient = await enrol(2);
  fake.creditWallet(Number(sender.account.split(':')[2]), 10_000n);
  const workflowId = `wf-refusal-${k}-${uuidv7(NOW)}`;
  const transfers = new TransferService(db);
  const deps: PerDiemMoveDeps = { db, flags: new StaticFlags(undefined, { 'p2p.enabled': true, 'wallet.perDiem': true }), transfers, port, provider, homeOf: async () => home };
  const input = { workflowId, senderEnrolmentId: sender.id, recipientEnrolmentId: recipient.id, amount: usd(2_500n) };
  return {
    ...{ fake, chapter, provider, port, home, sender, recipient, workflowId, transfers, deps, input },
    move: () => runPerDiemMove(deps, input, NOW),
    loseNext: (leg: MoveLeg) => void (lose = legMemo(legKey(workflowId, leg))),
    land: async () => void (await fake.fetch(...lost!)),
    refuse: (leg: MoveLeg, code: string) => fake.refuseBook(wire(legKey(workflowId, leg)), code),
    after: (ms: number) => void (clock.t = new Date(clock.t.getTime() + ms)),
    balance: async (ref: string) => (await port.account(ref)).balance.minor,
    state: async (leg: MoveLeg) => (await transfers.byKey(legKey(workflowId, leg)))?.state,
    cases: async () => (await db.query(`select kind from ops.case where dedupe_key = $1`, [stuckCaseKey(workflowId)])).rows,
    payments: () => fake.bookPaymentIds(chapter).filter((p) => p.status === 'sent').length,
  };
}
type World = Awaited<ReturnType<typeof world>>;

const unsure = async (w: World, leg: MoveLeg) => {
  await expect(w.move()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  expect(await w.state(leg)).toBe('submitted');
  const t = (await w.transfers.byKey(legKey(w.workflowId, leg)))!;
  expect(await getMarker(db, REJECTION_MARKER, t.id)).toBeUndefined();
  expect(await w.state('undo')).toBeUndefined();
  expect(await w.cases()).toEqual([]);
};

/** Runs the move until it ends: a payment found on a read-back is pending once, then read by its ref. */
const finish = async (w: World) => {
  let r = await w.move();
  for (let i = 0; i < 3 && r.status === 'pending'; i++) r = await w.move();
  return r;
};

describe('a refused per-diem leg is final only when no earlier request can still land (T-1909)', () => {
  it('M1 the first leg stays submitted while an earlier request can land, and settles once it has', async () => {
    const w = await world();
    w.loseNext('out');
    await expect(w.move()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    w.refuse('out', 'INSUFFICIENT_FUNDS');
    await unsure(w, 'out');
    expect(await w.state('in')).toBeUndefined();
    await w.land();
    expect((await finish(w)).status).toBe('settled');
    expect(w.payments()).toBe(2);
    expect(await w.balance(w.sender.account)).toBe(7_500n);
    expect(await w.balance(w.recipient.account)).toBe(2_500n);
  });

  it('M2 the second leg stays submitted with no compensation, and settles once the earlier request lands', async () => {
    const w = await world();
    w.loseNext('in');
    await expect(w.move()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    w.refuse('in', 'ACCOUNT_FROZEN');
    await unsure(w, 'in');
    await w.land();
    expect((await finish(w)).status).toBe('settled');
    expect(await w.state('undo')).toBeUndefined();
    expect(w.payments()).toBe(2);
    expect(await w.balance(w.sender.account)).toBe(7_500n);
    expect(await w.balance(w.recipient.account)).toBe(2_500n);
  });

  it('M3 a first and only refusal of the first leg answers the member at once', async () => {
    const w = await world();
    w.refuse('out', 'INSUFFICIENT_FUNDS');
    await expect(w.move()).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(await w.state('out')).toBe('failed');
    expect(w.payments()).toBe(0);
  });

  it('M4 a first and only refusal of the second leg is compensated at once', async () => {
    const w = await world();
    w.refuse('in', 'ACCOUNT_FROZEN');
    expect((await w.move()).status).toBe('failed');
    expect([await w.state('in'), await w.state('undo')]).toEqual(['failed', 'settled']);
    expect(await w.balance(w.sender.account)).toBe(10_000n);
  });

  it('M5 a refusal after the window with no payment is final: the sender is compensated once', async () => {
    const w = await world();
    w.loseNext('in');
    await expect(w.move()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    w.refuse('in', 'ACCOUNT_CLOSED');
    await unsure(w, 'in');
    w.after(WINDOW);
    w.refuse('in', 'ACCOUNT_CLOSED');
    expect((await w.move()).status).toBe('failed');
    expect([await w.state('in'), await w.state('undo')]).toEqual(['failed', 'settled']);
    expect((await w.move()).status).toBe('failed');
    expect(await w.balance(w.sender.account)).toBe(10_000n);
    expect(await w.balance(w.recipient.account)).toBe(0n);
  });

  it('M6 the leg driver keeps an unsure leg submitted with no marker, and fails it on a final refusal', async () => {
    const w = await world();
    const key = `allow-${uuidv7(NOW)}:in`;
    const leg = () =>
      new PerDiemLeg({ db, transfers: w.transfers, provider: w.provider, port: async () => w.port, key, kind: 'allowance', memo: key, note: 'leg-test', amount: usd(500n), toPartyId: w.recipient.party, refs: async () => ({ fromRef: w.home, toRef: w.recipient.account }), stuck: async () => undefined, now: NOW }).run();
    w.fake.refuseBook(wire(key), 'SOMETHING_NEW');
    await expect(leg()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    w.fake.refuseBook(wire(key), 'ACCOUNT_FROZEN');
    // The first request was answered, so this refusal is final.
    expect(await leg()).toMatchObject({ state: 'rejected', reason: 'ACCOUNT_FROZEN' });
    const t = (await w.transfers.byKey(key))!;
    expect(t.state).toBe('failed');
    expect(await getMarker(db, REJECTION_MARKER, t.id)).toBe('ACCOUNT_FROZEN');
  });

  it.each(['out', 'in'] as const)('M7 a used key on the %s leg opens the stuck case and is never failed or compensated', async (leg) => {
    const w = await world();
    w.loseNext(leg);
    await expect(w.move()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    w.refuse(leg, 'DUPLICATE_PAYMENT');
    await unsure(w, leg);
    w.after(WINDOW);
    w.refuse(leg, 'ACCOUNT_FROZEN');
    await unsure(w, leg);
    // A day on, the same answer asks a person.
    w.refuse(leg, 'ACCOUNT_FROZEN');
    await expect(runPerDiemMove(w.deps, w.input, new Date(NOW.getTime() + 25 * 60 * 60_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(await w.cases()).toEqual([{ kind: 'per_diem_move_stuck' }]);
    expect(await w.state(leg)).toBe('submitted');
    expect(await w.state('undo')).toBeUndefined();
  });

  const DAY = 24 * 60 * 60_000;
  const bookPosts = (w: World) => w.fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/payments')).length;

  it('M8 a second leg first sent days after its move started is sent', async () => {
    const w = await world();
    w.loseNext('out');
    await expect(w.move()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await w.land();
    w.after(3 * DAY);
    expect((await finish(w)).status).toBe('settled');
    expect(await w.balance(w.recipient.account)).toBe(2_500n);
  });

  it('M9 an allowance leg run again days later is sent when nothing had been sent under its key', async () => {
    const w = await world();
    const key = `allow-${uuidv7(NOW)}:in`;
    const leg = () =>
      new PerDiemLeg({ db, transfers: w.transfers, provider: w.provider, port: async () => w.port, key, kind: 'allowance', memo: key, note: 'leg-test', amount: usd(500n), toPartyId: w.recipient.party, refs: async () => ({ fromRef: w.home, toRef: w.recipient.account }), stuck: async () => undefined, now: NOW }).run();
    w.fake.setSubAccountStatus(w.chapter, 'Closed');
    await expect(leg()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(bookPosts(w)).toBe(0);
    w.fake.setSubAccountStatus(w.chapter, 'Open');
    w.after(3 * DAY);
    expect(await leg()).toMatchObject({ state: 'settled' });
  });

  it('M10 a leg whose first request is a day old is not sent again, and reaches a person', async () => {
    const w = await world();
    w.loseNext('in');
    await expect(w.move()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    const posts = bookPosts(w);
    w.after(DAY);
    await expect(runPerDiemMove(w.deps, w.input, new Date(NOW.getTime() + DAY + 60_000))).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(bookPosts(w)).toBe(posts);
    expect(await w.cases()).toEqual([{ kind: 'per_diem_move_stuck' }]);
    expect(await w.state('in')).toBe('submitted');
    expect(await w.state('undo')).toBeUndefined();
  });
});

