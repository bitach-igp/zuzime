// TST-PAY-005 the caller's own purse sends, from the moment they are recorded (T-2047, REQ-PAY-001, REQ-PAY-005): `GET /transfers`
// answers every send of the last 24 hours in any state, with a journal or none, by the recipient's id. It reads the recorded sends,
// not the ledger. Another member's send, a send received, a per-diem leg (one party) and another kind of transfer are not in it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { money, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { generateSigningKey } from '../auth/tokens.ts';
import { StaticFlags } from '../billing/capabilities.ts';
import { RECENT_SEND_MS } from '../cards/per-diem-card-handlers.ts';
import { createApp, type App } from '../app.ts';
import { dispatch } from '../server.ts';
import { signedUp } from '../test-accounts.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import type { TransferKind } from '../transfers/service.ts';
import type { TransferEvent } from '../transfers/state-machine.ts';

let db: TestDatabase;
let app: App;
const NOW = new Date('2026-11-10T09:00:00Z');
const ago = (ms: number) => new Date(NOW.getTime() - ms);
let serial = 0;

interface Sent {
  id: string;
  toPartyId: string;
  amount: { minor: string; currency: string };
  createdAt: string;
  state: string;
}
type Page = { items: Sent[]; nextCursor?: string };

async function member(): Promise<{ partyId: string; token: string }> {
  const partyId = await signedUp(app.services.identity, uuidv7(NOW));
  return { partyId, token: (await app.services.tokens.issue({ partyId, deviceId: 'phone', roles: ['member'] })).accessToken };
}
const get = (token: string | undefined, query = '') => dispatch(app, { method: 'GET', url: `/v1/transfers${query}`, headers: token ? { authorization: `Bearer ${token}` } : {}, rawBody: '', now: NOW });
const read = async (token: string, query = '') => {
  const r = await get(token, query);
  expect(r.status).toBe(200);
  return r.body as Page;
};

/** One recorded transfer, then moved by these events. With `journal`, a journal of its own posts and is recorded on the last step. */
async function record(o: { from?: string; to?: string; minor?: bigint; kind?: TransferKind; at?: Date; events?: TransferEvent[]; journal?: boolean }): Promise<string> {
  const { transfers, ledger, accounts } = app.services;
  const at = o.at ?? NOW;
  const t = await transfers.create({ idempotencyKey: `sent-${String(++serial).padStart(6, '0')}`, kind: o.kind ?? 'p2p', ...(o.from ? { fromPartyId: o.from } : {}), ...(o.to ? { toPartyId: o.to } : {}), amount: money(o.minor ?? 5_000n, 'USD') }, at);
  let journalId: string | undefined;
  if (o.journal) {
    const wallet = await accounts.memberAccount(o.from!, 'wallet', 'USD');
    const partner = await accounts.systemAccount('partner_settlement', 'USD');
    journalId = (await ledger.post({ idempotencyKey: `${t.idempotencyKey}:settle`, kind: 'p2p', transferId: t.id, effectiveAt: at, postings: [{ accountId: wallet, currency: 'USD', amountMinor: t.amount.minor }, { accountId: partner, currency: 'USD', amountMinor: -t.amount.minor }] })).id;
  }
  for (const [i, event] of (o.events ?? []).entries()) await transfers.apply(t.id, event, at, i === (o.events ?? []).length - 1 && journalId ? { journalId } : {});
  return t.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  // Every money flag off: a flag switched off after a send must not hide it.
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'US', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', clock: () => NOW, flags: new StaticFlags(undefined, {}) });
}, 60_000);
afterAll(async () => db.close());

const STATES: readonly [string, TransferEvent[], string][] = [
  ['created', [], 'pending'],
  ['submitted', ['submit'], 'pending'],
  ['pending_hold', ['submit', 'hold'], 'held'],
  ['pending', ['submit', 'hold', 'release_hold'], 'pending'],
  ['settled', ['submit', 'settle'], 'settled'],
  ['failed', ['fail'], 'failed'],
  ['cancelled', ['cancel'], 'cancelled'],
  ['reversed', ['submit', 'settle', 'reverse'], 'returned'],
];

describe("the caller's own sends (TST-PAY-005, T-2047)", () => {
  it.each(STATES)('a %s send is read, with no journal and with one', async (stored, events, said) => {
    const from = await member();
    const to = await member();
    const bare = await record({ from: from.partyId, to: to.partyId, events, at: ago(2_000) });
    const journalled = await record({ from: from.partyId, to: to.partyId, minor: 700n, events, journal: true, at: ago(1_000) });
    expect((await app.services.transfers.get(bare))!.state).toBe(stored);
    expect(await read(from.token)).toEqual({
      items: [
        { id: journalled, toPartyId: to.partyId, amount: { minor: '700', currency: 'USD' }, createdAt: ago(1_000).toISOString(), state: said },
        { id: bare, toPartyId: to.partyId, amount: { minor: '5000', currency: 'USD' }, createdAt: ago(2_000).toISOString(), state: said },
      ],
    });
  });

  it("another member's send, one received, a per-diem leg and another kind are not read", async () => {
    const me = await member();
    const other = await member();
    const third = await member();
    const mine = await record({ from: me.partyId, to: other.partyId });
    await record({ from: other.partyId, to: me.partyId });
    await record({ from: other.partyId, to: third.partyId });
    await record({ from: me.partyId });
    await record({ to: me.partyId });
    await record({ from: me.partyId, to: other.partyId, kind: 'allowance' });
    expect((await read(me.token)).items.map((t) => t.id)).toEqual([mine]);
    expect((await read(third.token)).items).toEqual([]);
  });

  it('takes a send at both edges of the window and none older', async () => {
    const me = await member();
    const to = await member();
    const sent = (at: Date) => record({ from: me.partyId, to: to.partyId, at });
    await sent(ago(RECENT_SEND_MS + 1));
    const edge = await sent(ago(RECENT_SEND_MS));
    const now = await sent(NOW);
    expect((await read(me.token)).items.map((t) => t.id)).toEqual([now, edge]);
  });

  it('pages by the cursor to the end of the window, without repeats, when sends share a millisecond', async () => {
    const me = await member();
    const to = await member();
    const made: string[] = [];
    for (let i = 0; i < 53; i++) made.push(await record({ from: me.partyId, to: to.partyId }));
    await record({ from: me.partyId, to: to.partyId, at: ago(RECENT_SEND_MS + 1) });
    const first = await read(me.token);
    expect(first.items).toHaveLength(50);
    const second = await read(me.token, `?cursor=${first.nextCursor}`);
    expect(second.items).toHaveLength(3);
    expect(second).not.toHaveProperty('nextCursor');
    expect([...first.items, ...second.items].map((t) => t.id).sort()).toEqual([...made].sort());
    expect((await read(me.token, '?limit=5')).items).toHaveLength(5);
    expect((await get(me.token, '?cursor=bm90LWEtY3Vyc29y')).status).toBe(422);
  });

  it('needs a signed-in member', async () => {
    expect((await get(undefined)).status).toBe(401);
  });
});
