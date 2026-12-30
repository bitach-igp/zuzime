// T-0685 (REQ-LED-001, REQ-ADM-002): a ledger correction is proposed by finance, approved by two other finance users, and
// executes as ONE reversing journal. Driven over the HTTP dispatcher and PGlite with staff tokens.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import { uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { staffFor, staffOf, stepUpHeaders } from '../test-staff.ts';
import { signedUp } from '../test-accounts.ts';
import { createApp, type App } from '../app.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { AuditService, hashState } from '../audit/service.ts';
import type { Database, SqlClient } from '../db.ts';
import { reserveKey, unreserveKey } from '../fx/service.ts';
import { PostgresLedger } from '../ledger/post.ts';
import type { TransferKind } from '../transfers/service.ts';
import type { TransferEvent } from '../transfers/state-machine.ts';
import { closedRefundKey, refundKey } from '../wallet/load-refunds.ts';
import { LedgerCorrections } from './ledger-correction.ts';
import { approveOwn, stateDeployment } from '../test-approvals.ts';

let db: TestDatabase;
let app: App;
let privateKey: CryptoKey;
const NOW = new Date('2026-11-01T09:00:00Z');
const acct = { usd: uuidv7(), usd2: uuidv7(), ils: uuidv7(), ils2: uuidv7(), ils3: uuidv7() };

const token = (sub: string, roles: string[]) =>
  staffFor(db, sub, roles, { key: privateKey, now: NOW }).then((x) => x.token(NOW));
const call = async (method: string, url: string, body: unknown, who: string, roles: string[] = ['finance'], headers: Record<string, string> = {}) =>
  dispatch(app, { method, url, headers: await stepUpHeaders(app.services.identity, { authorization: `Bearer ${await token(who, roles)}`, ...headers }, NOW), rawBody: body === undefined ? '' : JSON.stringify(body), now: NOW });
const propose = (journalId: string, key: string, who = 'fin-1', reason = 'posted to the wrong wallet') => call('POST', '/v1/admin/ledger-corrections', { journalId, reason }, who, ['finance'], { 'idempotency-key': key });
const body = (r: { body?: unknown }) => r.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A two-currency journal: USD and ILS legs, each balanced. */
async function journal(key: string): Promise<string> {
  const j = await app.services.ledger.post({
    idempotencyKey: key,
    kind: 'adjustment',
    postings: [
      { accountId: acct.usd, currency: 'USD', amountMinor: 12_345n },
      { accountId: acct.usd2, currency: 'USD', amountMinor: -12_345n },
      { accountId: acct.ils, currency: 'ILS', amountMinor: -4_000n },
      { accountId: acct.ils2, currency: 'ILS', amountMinor: 4_000n },
    ],
  });
  return j.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const pair = await generateKeyPair('ES256');
  privateKey = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'admin-1', alg: 'ES256', use: 'sig' };
  app = createApp({ db, registry: new SimulatorHost().registry, market: 'IL', signingKey: await generateSigningKey(), issuer: 'https://api.zuz.example', staffJwks: [jwk], clock: () => NOW });
  for (const [id, cur] of [[acct.usd, 'USD'], [acct.usd2, 'USD'], [acct.ils, 'ILS'], [acct.ils2, 'ILS'], [acct.ils3, 'ILS']] as const) {
    await db.query(`insert into ledger.account (id, owner_party_id, type, currency, normal_side) values ($1, null, 'partner_settlement', $2, 'D')`, [id, cur]);
  }
}, 60_000);
afterAll(async () => db.close());

describe('POST /v1/admin/ledger-corrections (T-0685)', () => {
  it('proposes with finance and an Idempotency-Key; others and a bad key are refused; a replay returns the same request', async () => {
    const jid = await journal('orig-propose');
    expect((await call('POST', '/v1/admin/ledger-corrections', { journalId: jid, reason: 'x' }, 'ops-1', ['ops'], { 'idempotency-key': 'key-propose-1' })).status).toBe(403);
    expect((await call('POST', '/v1/admin/ledger-corrections', { journalId: jid, reason: 'x' }, 'fin-1', ['finance'], { 'idempotency-key': 'short' })).status).toBe(422);
    expect((await call('POST', '/v1/admin/ledger-corrections', { journalId: jid, reason: '  ' }, 'fin-1', ['finance'], { 'idempotency-key': 'key-propose-1' })).status).toBe(422);
    expect((await propose(uuidv7(), 'key-propose-missing')).status).toBe(404);

    const r = await propose(jid, 'key-propose-1');
    expect(r.status).toBe(201);
    expect(body(r)).toMatchObject({ journalId: jid, reason: 'posted to the wrong wallet', status: 'awaiting_second_approval', required: 2, approvals: 0, requestedBy: staffOf(db, 'fin-1').staffId });
    expect(body(r)['reversal']).toBeUndefined();
    const again = await propose(jid, 'key-propose-1');
    expect(body(again)['id']).toBe(body(r)['id']);
    expect((await propose(await journal('orig-other'), 'key-propose-1')).status).toBe(409); // the key belongs to another correction
  });

  it('the proposer cannot approve; the second distinct approval posts ONE balanced reversing journal and an audit entry', async () => {
    const jid = await journal('orig-exec');
    const id = body(await propose(jid, 'key-exec-0001'))['id'] as string;
    const before = await app.services.ledger.balance(acct.usd, 'USD');

    expect((await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-1')).status).toBe(403); // proposer
    expect((await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'ops-9', ['ops'])).status).toBe(403); // not finance
    expect((await db.query('select 1 from ledger.journal where reverses_id = $1', [jid])).rowCount).toBe(0);

    const first = await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-2');
    expect(first.status).toBe(200);
    expect(body(first)).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });
    expect((await db.query('select 1 from ledger.journal where reverses_id = $1', [jid])).rowCount).toBe(0);
    expect((await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-2')).status).toBe(409); // one person decides once

    const second = await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-3');
    expect(second.status).toBe(200);
    expect(body(second)).toMatchObject({ status: 'approved', approvals: 2 });
    const rev = body(second)['reversal'] as { journalId: string; totals: { currency: string; minor: string }[] };
    expect(rev.totals).toEqual(expect.arrayContaining([{ currency: 'ILS', minor: '0' }, { currency: 'USD', minor: '0' }]));

    const row = await db.query<{ id: string; idempotency_key: string; reverses_id: string; kind: string }>('select id, idempotency_key, reverses_id, kind from ledger.journal where reverses_id = $1', [jid]);
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0]).toMatchObject({ id: rev.journalId, idempotency_key: `${id}:reverse`, reverses_id: jid });
    const postings = await db.query<{ account_id: string; amount_minor: string }>('select account_id, amount_minor::text from ledger.posting where journal_id = $1', [rev.journalId]);
    expect(Object.fromEntries(postings.rows.map((p) => [p.account_id, BigInt(p.amount_minor)]))).toEqual({ [acct.usd]: -12_345n, [acct.usd2]: 12_345n, [acct.ils]: 4_000n, [acct.ils2]: -4_000n });
    expect(await app.services.ledger.balance(acct.usd, 'USD')).toBe(before - 12_345n);
    // the original journal's rows were not touched
    expect((await db.query('select 1 from ledger.posting where journal_id = $1', [jid])).rowCount).toBe(4);

    const audit = (await app.services.audit.list(`journal:${jid}`)).filter((e) => e.action === 'ledger_correction.execute');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: staffOf(db, 'fin-3').staffId, actorRole: 'finance', reason: 'posted to the wrong wallet', payload: { approvalId: id, reversalJournalId: rev.journalId } });

    // replay: no second journal, no second audit entry, the same reversal
    const replay = await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-4');
    expect(replay.status).toBe(200);
    expect((body(replay)['reversal'] as { journalId: string }).journalId).toBe(rev.journalId);
    expect((await app.services.audit.list(`journal:${jid}`)).filter((e) => e.action === 'ledger_correction.execute')).toHaveLength(1);
    expect((await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-1')).status).toBe(403); // the proposer still cannot
    expect(await app.services.ledger.reverse(jid, `${id}:reverse`)).toMatchObject({ id: rev.journalId }); // ledger-level replay of the same key
  });

  it('an audit write that fails leaves no reversal, and a repeat of the approval writes both, once (T-2113)', async () => {
    const jid = await journal('orig-audit-fails');
    const id = body(await propose(jid, 'key-audit-fails-1'))['id'] as string;
    await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-2');
    const fin3 = { partyId: staffOf(db, 'fin-3').staffId, role: 'finance' };
    const balance = await app.services.ledger.balance(acct.usd, 'USD');
    const entries = async () => (await app.services.audit.list(`journal:${jid}`)).filter((e) => e.action === 'ledger_correction.execute');
    // The entry is written and then the write fails: whatever the entry shares its transaction with goes with it.
    class Failing extends AuditService {
      override async record(...args: Parameters<AuditService['record']>): ReturnType<AuditService['record']> {
        await super.record(...args);
        throw new Error('the audit write failed');
      }
    }
    const failing = new LedgerCorrections(db, app.services.approvals, app.services.ledger, new Failing(db));
    await expect(failing.approve(id, fin3, NOW)).rejects.toThrow('the audit write failed');
    expect(await reversalsOf(jid)).toBe(0);
    expect(await app.services.ledger.balance(acct.usd, 'USD')).toBe(balance);
    expect(await entries()).toHaveLength(0);
    expect(await app.services.approvals.get(id)).toMatchObject({ status: 'approved', approvals: 2 });

    const retry = await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-4');
    expect(retry.status).toBe(200);
    const rev = (body(retry)['reversal'] as { journalId: string }).journalId;
    expect(await reversalsOf(jid)).toBe(1);
    expect(await app.services.ledger.balance(acct.usd, 'USD')).toBe(balance - 12_345n);
    const written = await entries();
    expect(written).toHaveLength(1);
    // The person whose approval wrote the reversal, and the fields of the entry.
    expect(written[0]).toMatchObject({ actorId: staffOf(db, 'fin-4').staffId, actorRole: 'finance', subject: `journal:${jid}`, reason: 'posted to the wrong wallet', at: NOW.toISOString(), beforeHash: hashState({ journalId: jid, reversed: false }), afterHash: hashState({ journalId: jid, reversed: true, reversalJournalId: rev }) });
    expect(written[0]!.payload).toEqual({ approvalId: id, journalId: jid, reversalJournalId: rev, requestedBy: staffOf(db, 'fin-1').staffId });

    // Repeated after success, by either approver or another: nothing more is written.
    const all = async () => (await db.query<{ n: string }>('select ((select count(*) from ledger.journal) + (select count(*) from audit.entry))::text as n')).rows[0]!.n;
    const before = await all();
    for (const who of ['fin-3', 'fin-4']) {
      const again = await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, who);
      expect(again.status).toBe(200);
      expect(body(again)['reversal']).toEqual(body(retry)['reversal']);
    }
    expect(await all()).toBe(before);
    expect(await app.services.audit.verify()).toMatchObject({ ok: true });
  });

  it('a journal already reversed answers IDEMPOTENCY_CONFLICT at the proposal and at the execution', async () => {
    const jid = await journal('orig-twice');
    const a = body(await propose(jid, 'key-twice-0001'))['id'] as string; // proposed before either executes
    const b = body(await propose(jid, 'key-twice-0002'))['id'] as string;
    for (const who of ['fin-2', 'fin-3']) await call('POST', `/v1/admin/ledger-corrections/${a}/approve`, undefined, who);
    const late = await propose(jid, 'key-twice-0003');
    expect(late.status).toBe(409);
    expect(body(late)['code']).toBe('IDEMPOTENCY_CONFLICT');
    await call('POST', `/v1/admin/ledger-corrections/${b}/approve`, undefined, 'fin-2');
    const second = await call('POST', `/v1/admin/ledger-corrections/${b}/approve`, undefined, 'fin-3');
    expect(second.status).toBe(409);
    expect(body(second)['code']).toBe('IDEMPOTENCY_CONFLICT');
    expect((await db.query('select 1 from ledger.journal where reverses_id = $1', [jid])).rowCount).toBe(1);
  });

  it('rejecting executes nothing and closes the request; the proposer may withdraw', async () => {
    const jid = await journal('orig-reject');
    const id = body(await propose(jid, 'key-reject-001'))['id'] as string;
    expect((await call('POST', `/v1/admin/ledger-corrections/${id}/reject`, {}, 'fin-2')).status).toBe(422); // a reason is required
    const rej = await call('POST', `/v1/admin/ledger-corrections/${id}/reject`, { reason: 'not needed' }, 'fin-2');
    expect(rej.status).toBe(200);
    expect(body(rej)).toMatchObject({ status: 'rejected' });
    expect((await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-3')).status).toBe(409);
    expect((await db.query('select 1 from ledger.journal where reverses_id = $1', [jid])).rowCount).toBe(0);

    const w = body(await propose(jid, 'key-reject-002'))['id'] as string;
    expect((await call('POST', `/v1/admin/ledger-corrections/${w}/reject`, { reason: 'withdrawn' }, 'fin-1')).status).toBe(200);
    expect((await db.query('select 1 from ledger.journal where reverses_id = $1', [jid])).rowCount).toBe(0);
  });

  it('an approval id of another kind is not a correction', async () => {
    const r = await call('POST', `/v1/admin/ledger-corrections/${uuidv7()}/approve`, undefined, 'fin-2');
    expect(r.status).toBe(404);
  });
});

/** A card hold as JIT posts it (`jit:{authId}`), from the purse `ils` to the pending account `ils2`, and the journal that ends it, when one is asked for: a release gives the purse back, a clearing pays `ils3`. */
async function hold(authId: string): Promise<{ id: string; end: (kind: 'card_clearing' | 'auth_release') => Promise<string> }> {
  const leg = (accountId: string, amountMinor: bigint) => ({ accountId, currency: 'ILS' as const, amountMinor });
  const j = await app.services.ledger.post({ idempotencyKey: `jit:${authId}`, kind: 'auth_hold', postings: [leg(acct.ils, 1_800n), leg(acct.ils2, -1_800n)], metadata: { authId } });
  return { id: j.id, end: async (kind) => (await app.services.ledger.post({ idempotencyKey: `jit:${authId}:end`, kind, postings: [leg(acct.ils2, 1_800n), leg(kind === 'auth_release' ? acct.ils : acct.ils3, -1_800n)], metadata: { authId } })).id };
}
/** What the purse has paid and what the pending account holds, in agorot. */
const balances = async () => ({ paid: await app.services.ledger.balance(acct.ils, 'ILS'), pending: -(await app.services.ledger.balance(acct.ils2, 'ILS')) });
let keys = 0;
const proposeAny = (journalId: string) => propose(journalId, `key-chain-${++keys}`);
/** Proposes and approves the correction of `journalId`; answers the reversing journal's id. */
const correctIt = async (journalId: string): Promise<string> => {
  const p = await proposeAny(journalId);
  expect(p.status, JSON.stringify(body(p))).toBe(201);
  const done = await approveTwice(body(p)['id'] as string);
  expect(done.status).toBe(200);
  return (body(done)['reversal'] as { journalId: string }).journalId;
};
const expectRefused = (r: { status: number; body?: unknown }, words: string) => {
  expect(r.status).toBe(409);
  expect(body(r)).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  expect(JSON.stringify(body(r))).toContain(words);
};
const reversalsOf = async (id: string) => (await db.query('select 1 from ledger.journal where reverses_id = $1', [id])).rows.length;
const approveTwice = async (id: string) => {
  await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-2');
  return call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-3');
};

describe('a correction of a card hold (T-1899)', () => {
  it.each(['card_clearing', 'auth_release'] as const)('is refused at the proposal once a %s has ended the hold; the journal that ended it can be corrected', async (kind) => {
    const h = await hold(`prop-${kind}`);
    const endId = await h.end(kind);
    const r = await propose(h.id, `key-hold-p-${kind}`);
    expect(r.status).toBe(409);
    expect(body(r)).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(JSON.stringify(body(r))).toContain('correct that journal first');
    expect(await reversalsOf(h.id)).toBe(0);
    const c = body(await propose(endId, `key-hold-e-${kind}`))['id'] as string;
    expect((await approveTwice(c)).status).toBe(200);
    expect(await reversalsOf(endId)).toBe(1);
  });

  it.each(['card_clearing', 'auth_release'] as const)('proposed before a %s and approved after it is refused at the execution: nothing is posted and the approval can be read', async (kind) => {
    const h = await hold(`exec-${kind}`);
    const id = body(await propose(h.id, `key-hold-x-${kind}`))['id'] as string;
    await h.end(kind);
    const second = await approveTwice(id);
    expect(second.status).toBe(409);
    expect(body(second)).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(JSON.stringify(body(second))).toContain('correct that journal first');
    const retry = await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-4');
    expect(retry.status).toBe(409);
    expect(body(retry)).toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await reversalsOf(h.id)).toBe(0);
    expect(await app.services.approvals.get(id)).toMatchObject({ status: 'approved', approvals: 2 });
    expect((await app.services.audit.list(`journal:${h.id}`)).filter((e) => e.action === 'ledger_correction.execute')).toHaveLength(0);
    // A replay of the proposal answers the same request, with no reversal.
    const replay = await propose(h.id, `key-hold-x-${kind}`);
    expect(body(replay)).toMatchObject({ id, status: 'approved' });
    expect(body(replay)['reversal']).toBeUndefined();
  });

  it('an open hold is corrected once, and a later approval answers the same reversal', async () => {
    const h = await hold('open');
    const id = body(await propose(h.id, 'key-hold-open-1'))['id'] as string;
    const done = await approveTwice(id);
    expect(done.status).toBe(200);
    const replay = await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-4');
    expect(replay.status).toBe(200);
    expect(body(replay)['reversal']).toEqual(body(done)['reversal']);
    expect(await reversalsOf(h.id)).toBe(1);
  });

  it.each(['card_clearing', 'auth_release'] as const)('is accepted once the %s is corrected: pending ends at zero and the purse whole', async (kind) => {
    const before = await balances();
    const h = await hold(`chain-${kind}`);
    const endId = await h.end(kind);
    await correctIt(endId);
    expect(await balances()).toEqual({ paid: before.paid + 1_800n, pending: before.pending + 1_800n });
    await correctIt(h.id);
    expect(await balances()).toEqual(before);
  });

  it('is refused again once the corrected clearing is put back in force, and accepted once it is out again, however long the line', async () => {
    const before = await balances();
    const h = await hold('chain-back');
    const out = await correctIt(await h.end('card_clearing'));
    const back = await correctIt(out);
    expect(await balances()).toEqual({ paid: before.paid + 1_800n, pending: before.pending });
    expectRefused(await proposeAny(h.id), 'correct that journal first');
    const outAgain = await correctIt(back);
    await correctIt(h.id);
    expect(await balances()).toEqual(before);
    expectRefused(await proposeAny(outAgain), 'stays corrected');
  });

  it('proposed while the clearing is out of force and approved after it is back is refused at the execution', async () => {
    const h = await hold('chain-back-late');
    const out = await correctIt(await h.end('card_clearing'));
    const id = body(await proposeAny(h.id))['id'] as string;
    await correctIt(out);
    expectRefused(await approveTwice(id), 'correct that journal first');
    expect(await reversalsOf(h.id)).toBe(0);
  });

  it('the correction of a hold is final: its reversal is not correctable', async () => {
    const h = await hold('chain-final');
    const reversal = await correctIt(h.id);
    const before = await balances();
    expectRefused(await proposeAny(reversal), 'is final: a first claim after it is charged in full, and a clearing already corrected is not charged again');
    expect(await reversalsOf(reversal)).toBe(0);
    expect(await balances()).toEqual(before);
  });

  it.each(['card_clearing', 'auth_release'] as const)('a corrected %s is not put back in force once the hold is corrected, at the proposal and at the execution', async (kind) => {
    const h = await hold(`chain-put-back-${kind}`);
    const out = await correctIt(await h.end(kind));
    const early = body(await proposeAny(out))['id'] as string;
    await correctIt(h.id);
    const before = await balances();
    const words = kind === 'card_clearing' ? 'its clearing stays corrected and is not charged again' : 'its release stays corrected: a first claim after it is charged in full';
    expectRefused(await proposeAny(out), words);
    expectRefused(await approveTwice(early), words);
    expect(await reversalsOf(out)).toBe(0);
    expect(await balances()).toEqual(before);
  });

  it('a correction of any other journal, a reversal included, is as before', async () => {
    const first = await correctIt(await journal('orig-chain'));
    const second = await correctIt(first);
    await correctIt(second);
    // A key that ends like a hold's end, with no hold under it.
    const other = await app.services.ledger.post({ idempotencyKey: 'other:end', kind: 'adjustment', postings: [{ accountId: acct.ils, currency: 'ILS', amountMinor: 5n }, { accountId: acct.ils3, currency: 'ILS', amountMinor: -5n }] });
    await correctIt(await correctIt(other.id));
  });
});

describe('a correction and its transfer take turns (T-1998)', () => {
  /** A transfer of each kind up to where its journal is posted, and what ends it from there. */
  const KINDS: readonly { name: string; kind: TransferKind; posted: string; open: readonly TransferEvent[]; before: readonly TransferEvent[]; ends: TransferEvent }[] = [
    { name: 'a send', kind: 'p2p', posted: 'settle', before: ['submit'], open: [], ends: 'settle' },
    { name: 'a held send', kind: 'p2p', posted: 'release', before: ['submit', 'hold'], open: ['release_hold'], ends: 'settle' },
    { name: 'a cancelled send', kind: 'p2p', posted: 'hold', before: ['submit', 'hold'], open: [], ends: 'cancel' },
    { name: 'a load', kind: 'load', posted: 'settle', before: ['submit'], open: [], ends: 'settle' },
    { name: 'a held load', kind: 'load', posted: 'hold', before: ['submit'], open: ['hold', 'release_hold'], ends: 'fail' },
    { name: 'a payout', kind: 'payout', posted: 'settle', before: ['submit', 'hold', 'release_hold'], open: [], ends: 'settle' },
    { name: 'a conversion', kind: 'fx', posted: 'settle', before: ['submit'], open: [], ends: 'settle' },
    { name: 'a failed conversion', kind: 'fx', posted: 'reserve', before: ['submit'], open: [], ends: 'fail' },
  ];
  let seq = 0;
  const apply = (id: string, events: readonly TransferEvent[]) => events.reduce<Promise<unknown>>((p, e) => p.then(() => app.services.transfers.apply(id, e, NOW)), Promise.resolve());
  const legs = [{ accountId: acct.ils, currency: 'ILS' as const, amountMinor: 700n }, { accountId: acct.ils2, currency: 'ILS' as const, amountMinor: -700n }];
  /** A transfer with its journal posted and its row still open. */
  async function begun(k: Pick<(typeof KINDS)[number], 'kind' | 'posted' | 'before'> = KINDS[0]!, over: { journalKind?: string } = {}) {
    const key = `t1998-${++seq}-flow`;
    const party = uuidv7();
    const t = await app.services.transfers.create({ idempotencyKey: key, kind: k.kind, fromPartyId: party, toPartyId: party, amount: { minor: 700n, currency: 'ILS' } }, NOW);
    await apply(t.id, k.before);
    const j = await app.services.ledger.post({ idempotencyKey: `${key}:${k.posted}`, kind: over.journalKind ?? k.kind, transferId: t.id, postings: legs });
    return { id: t.id, key, party, journalId: j.id };
  }
  /** A request on record for a journal whose transfer is open now, whatever it was when the request was made. */
  const asked = async (journalId: string) =>
    (await app.services.approvals.request({ kind: 'ledger_correction', subject: `ledger-correction:t1998-${++seq}`, scope: 'platform', requestedBy: { partyId: staffOf(db, 'fin-1').staffId, role: 'finance' }, payload: { journalId, reason: 'posted twice' } }, NOW)).id;
  const reopen = (id: string, on: SqlClient = db) => on.query(`update ops.transfer set state = 'pending' where id = $1`, [id]);
  const endAgain = (id: string) => db.query(`update ops.transfer set state = 'settled' where id = $1`, [id]);
  const again = (id: string) => call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-4');
  const WAIT = 'has not ended: wait for its end';
  const corrections = async (journalId: string) => (await app.services.audit.list(`journal:${journalId}`)).filter((e) => e.action === 'ledger_correction.execute').length;

  it.each(KINDS)('$name: refused at the proposal and at the execution while it is open, accepted once it has ended', async (k) => {
    const f = await begun(k);
    const before = await balances();
    const id = await asked(f.journalId);
    expectRefused(await approveTwice(id), WAIT);
    for (const event of [undefined, ...k.open]) {
      if (event) await apply(f.id, [event]);
      expectRefused(await proposeAny(f.journalId), WAIT);
      expectRefused(await again(id), WAIT);
    }
    expect([await reversalsOf(f.journalId), await corrections(f.journalId)]).toEqual([0, 0]);
    expect(await balances()).toEqual(before);
    expect(await app.services.approvals.get(id)).toMatchObject({ status: 'approved', approvals: 2 });

    await apply(f.id, [k.ends]);
    expect((await proposeAny(f.journalId)).status).toBe(201);
    const done = await again(id);
    expect(done.status, JSON.stringify(body(done))).toBe(200);
    const reversal = body(done)['reversal'] as { journalId: string };
    expect(body(await again(id))['reversal']).toEqual(reversal);
    expect([await reversalsOf(f.journalId), await corrections(f.journalId)]).toEqual([1, 1]);
    expect(await balances()).toEqual({ paid: before.paid - 700n, pending: before.pending - 700n });
  });

  it('proposed after the end and approved while the transfer is open again is refused, and the same approval posts once it has ended', async () => {
    const f = await begun();
    await apply(f.id, ['settle']);
    const id = body(await proposeAny(f.journalId))['id'] as string;
    await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-2');
    await reopen(f.id);
    expectRefused(await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-3'), WAIT);
    expect(await reversalsOf(f.journalId)).toBe(0);
    await endAgain(f.id);
    for (let i = 0; i < 2; i += 1) expect((await again(id)).status).toBe(200);
    expect([await reversalsOf(f.journalId), await corrections(f.journalId)]).toEqual([1, 1]);
  });

  it('a transfer that opens between the reads of the execution and its lock is refused: the state is read under the lock of the row', async () => {
    const f = await begun();
    await apply(f.id, ['settle']);
    const id = await asked(f.journalId);
    const real = app.services.ledger.reverse.bind(app.services.ledger);
    app.services.ledger.reverse = async (...a: Parameters<typeof real>) => {
      await reopen(f.id, a[2]?.within);
      return real(...a);
    };
    try {
      expectRefused(await approveTwice(id), WAIT);
    } finally {
      app.services.ledger.reverse = real;
    }
    expect(await reversalsOf(f.journalId)).toBe(0);
  });

  it('a correction of a correction is judged by the transfer of the first journal', async () => {
    const f = await begun();
    await apply(f.id, ['settle']);
    const first = await correctIt(f.journalId);
    // The second correction carries no transfer id of its own.
    const second = (await app.services.ledger.post({ idempotencyKey: `${f.key}:second`, kind: 'reversal', reversesId: first, postings: legs })).id;
    await reopen(f.id);
    const id = await asked(second);
    expectRefused(await proposeAny(second), WAIT);
    expectRefused(await approveTwice(id), WAIT);
    expect(await reversalsOf(second)).toBe(0);
    await endAgain(f.id);
    expect((await again(id)).status).toBe(200);
    expect(await reversalsOf(second)).toBe(1);
  });

  it('a journal whose transfer id names no transfer is corrected as one with no transfer: no step can post for it', async () => {
    const j = await app.services.ledger.post({ idempotencyKey: 't1998-no-row', kind: 'adjustment', transferId: uuidv7(), postings: legs });
    await correctIt(j.id);
    expect(await reversalsOf(j.id)).toBe(1);
  });

  it('a card hold that belongs to a transfer meets both rules, the row locked first, then the hold, then the balances', async () => {
    const f = await begun({ kind: 'p2p', posted: 'hold', before: ['submit'] }, { journalKind: 'auth_hold' });
    expectRefused(await proposeAny(f.journalId), WAIT);
    await apply(f.id, ['settle']);
    const id = await asked(f.journalId);
    const end = await app.services.ledger.post({ idempotencyKey: `${f.key}:hold:end`, kind: 'auth_release', postings: legs.map((l) => ({ ...l, amountMinor: -l.amountMinor })) });
    expectRefused(await approveTwice(id), 'correct that journal first');
    await correctIt(end.id);

    const seen: string[] = [];
    const watched: Database = {
      query: (t, p) => db.query(t, p),
      transaction: (fn) => db.transaction((tx) => fn({ query: (t, p) => {
        const lock = /ops\.transfer .*for update/.test(t) ? 'transfer' : t.includes("'card-hold:'") ? 'hold' : t.includes('insert into ops.account_balance') ? 'balance' : undefined;
        if (lock) seen.push(lock);
        return tx.query(t, p);
      } })),
    };
    await new LedgerCorrections(watched, app.services.approvals, new PostgresLedger(watched), app.services.audit).approve(id, { partyId: staffOf(db, 'fin-4').staffId, role: 'finance' }, NOW);
    expect(seen).toEqual(['transfer', 'hold', 'balance', 'balance']);
    expect(await reversalsOf(f.journalId)).toBe(1);
  });

  /** An ended transfer with two journals: the first moves the money aside, the later one pays it from there. */
  async function built(kind: TransferKind, first: 'hold' | 'reserve', later: 'settle' | 'release') {
    const f = await begun({ kind, posted: first, before: ['submit'] });
    const l = await app.services.ledger.post({ idempotencyKey: `${f.key}:${later}`, kind, transferId: f.id, postings: [{ accountId: acct.ils2, currency: 'ILS', amountMinor: 700n }, { accountId: acct.ils3, currency: 'ILS', amountMinor: -700n }] });
    await apply(f.id, ['settle']);
    return { ...f, laterId: l.id };
  }
  const PAIRS = [['a held send', 'p2p', 'hold', 'release'], ['a held load', 'load', 'hold', 'release'], ['a payout', 'payout', 'reserve', 'settle'], ['a conversion', 'fx', 'reserve', 'settle']] as const;

  it.each(PAIRS)('%s: of its two journals the later one is corrected first, at the proposal and at the execution', async (_name, kind, first, later) => {
    const before = await balances();
    const f = await built(kind, first, later);
    const early = await asked(f.journalId);
    // A conversion has its own words (T-1968).
    const words = kind === 'fx' ? 'paid out of its reserve: correct its settlement first, then the reserve' : `The ${later} of this transfer is in force: correct that journal first, then the ${first}`;
    expectRefused(await proposeAny(f.journalId), words);
    expectRefused(await approveTwice(early), words);
    expect(await reversalsOf(f.journalId)).toBe(0);
    await correctIt(f.laterId);
    expect((await again(early)).status).toBe(200);
    expect([await reversalsOf(f.journalId), await reversalsOf(f.laterId)]).toEqual([1, 1]);
    expect(await balances()).toEqual(before);
  });

  // A conversion's reserve is not put back in force at all: fx/corrected-reserve.test.ts (T-1968).
  it.each(PAIRS.filter(([, kind]) => kind !== 'fx'))('%s: the later journal is put back in force only over the first one', async (_name, kind, first, later) => {
    const f = await built(kind, first, later);
    const out = await correctIt(f.laterId);
    // Back in force and out again: the line may be of any length.
    const back = await correctIt(out);
    expectRefused(await proposeAny(f.journalId), 'correct that journal first');
    const outAgain = await correctIt(back);
    const early = await asked(outAgain);
    const firstOut = await correctIt(f.journalId);
    const before = await balances();
    const words = `The ${first} of this transfer has been corrected: put it back in force first, then the ${later}`;
    expectRefused(await proposeAny(outAgain), words);
    expectRefused(await approveTwice(early), words);
    expect(await reversalsOf(outAgain)).toBe(0);
    expect(await balances()).toEqual(before);
    await correctIt(firstOut);
    expect((await again(early)).status).toBe(200);
    expect(await reversalsOf(outAgain)).toBe(1);
  });

  it('a later journal of another transfer, or one that is no step over the first, holds nothing back', async () => {
    const f = await begun({ kind: 'p2p', posted: 'hold', before: ['submit'] });
    await apply(f.id, ['settle']);
    await built('p2p', 'hold', 'release');
    await app.services.ledger.post({ idempotencyKey: `${f.key}:closed`, kind: 'adjustment', transferId: f.id, postings: legs });
    await correctIt(f.journalId);
  });

  it('a failed conversion whose reserve was corrected answers as one whose reserve was returned, and the money goes back once', async () => {
    const key = `t1998-${++seq}-fx`;
    const party = uuidv7();
    const { accounts, transfers, ledger, fx } = app.services;
    const [wallet, pending] = [await accounts.memberAccount(party, 'wallet', 'ILS'), await accounts.memberAccount(party, 'pending', 'ILS')];
    const conversion = async (k: string, fails = true) => {
      const t = await transfers.create({ idempotencyKey: k, kind: 'fx', fromPartyId: party, toPartyId: party, amount: { minor: 700n, currency: 'ILS' } }, NOW);
      await apply(t.id, ['submit']);
      const j = await ledger.post({ idempotencyKey: reserveKey(k), kind: 'fx', transferId: t.id, postings: [{ accountId: wallet, currency: 'ILS', amountMinor: 700n }, { accountId: pending, currency: 'ILS', amountMinor: -700n }] });
      if (fails) await transfers.apply(t.id, 'fail', NOW, { failureCode: 'QUOTE_EXPIRED' });
      return { id: t.id, reserve: j.id };
    };
    const held = async () => [await ledger.balance(wallet, 'ILS'), await ledger.balance(pending, 'ILS')];
    const c = await conversion(key);
    await correctIt(c.reserve);
    expect(await held()).toEqual([0n, 0n]);
    expect(await fx.closeKey(party, key, NOW)).toEqual({ closed: true });
    // The correction posted after the step's first look and before its lock.
    const late = await conversion(`${key}-late`);
    const real = ledger.reverse.bind(ledger);
    let once = true;
    ledger.reverse = async (...a: Parameters<typeof real>) => {
      if (once) {
        once = false;
        await correctIt(late.reserve);
      }
      return real(...a);
    };
    try {
      expect(await fx.closeKey(party, `${key}-late`, NOW)).toEqual({ closed: true });
    } finally {
      ledger.reverse = real;
    }
    expect(await held()).toEqual([0n, 0n]);
    expect((await db.query('select 1 from ledger.journal where idempotency_key = any($1::text[])', [[unreserveKey(key), unreserveKey(`${key}-late`)]])).rows).toEqual([]);

    // The sweep's repair takes one a run here: it passes over the two that are back and returns the one that is not.
    const open = await conversion(`${key}-open`);
    await fx.voidStale(new Date(NOW.getTime() + 60_000), undefined, 1);
    expect(await reversalsOf(open.reserve)).toBe(1);
    expect(await held()).toEqual([0n, 0n]);

    // One the sweep ends itself, corrected between its end and the return of its reserve: the run is a whole one.
    const swept = await conversion(`${key}-swept`, false);
    let ended = false;
    ledger.reverse = async (...a: Parameters<typeof real>) => {
      if (!ended && a[0] === swept.reserve) {
        ended = true;
        await correctIt(swept.reserve);
      }
      return real(...a);
    };
    try {
      expect((await fx.voidStale(new Date(NOW.getTime() + 3_600_000))).map((t) => t.id)).toContain(swept.id);
    } finally {
      ledger.reverse = real;
    }
    expect([ended, await reversalsOf(swept.reserve)]).toEqual([true, 1]);
    expect(await held()).toEqual([0n, 0n]);
    const listed = (await fx.list(party)).items;
    expect(listed.map((x) => [x.state, x.setAside])).toEqual(listed.map(() => ['not_converted', false]));
    expect(listed).toHaveLength(4);
  });
});

describe('a correction and a refund of the load take turns (T-2013)', () => {
  type Step = 'settle' | 'hold' | 'release' | 'closed';
  type RefundOf = 'closure' | 'closed member';
  /** What takes a refund to the state. */
  const TO = { created: [], submitted: ['submit'], settled: ['submit', 'settle'], failed: ['submit', 'fail'], cancelled: ['cancel'] } as const satisfies Record<string, readonly TransferEvent[]>;
  const FLOWS = [
    { of: 'closure', steps: ['settle'] },
    { of: 'closed member', steps: ['closed'] },
  ] as const satisfies readonly { of: RefundOf; steps: readonly Step[] }[];
  const under = (states: readonly (keyof typeof TO)[]) => FLOWS.flatMap((f) => states.map((state) => ({ ...f, state })));
  let seq = 0;
  const legs = [{ accountId: acct.ils, currency: 'ILS' as const, amountMinor: 700n }, { accountId: acct.ils2, currency: 'ILS' as const, amountMinor: -700n }];
  const amount = { minor: 700n, currency: 'ILS' as const };
  const apply = async (id: string, events: readonly TransferEvent[]) => {
    for (const e of events) await app.services.transfers.apply(id, e, NOW);
  };
  /** A load that has ended, with the journals of `steps`: settled, or failed when it was refused for a closed member. */
  async function load(steps: readonly Step[]) {
    const key = `t2013-${++seq}-load`;
    const party = uuidv7();
    const t = await app.services.transfers.create({ idempotencyKey: key, kind: 'load', fromPartyId: party, toPartyId: party, amount }, NOW);
    const journals: Partial<Record<Step, string>> = {};
    for (const s of steps) journals[s] = (await app.services.ledger.post({ idempotencyKey: `${key}:${s}`, kind: 'load', transferId: t.id, postings: legs })).id;
    await apply(t.id, ['submit', steps.includes('closed') ? 'fail' : 'settle']);
    return { id: t.id, party, journal: (s: Step) => journals[s]! };
  }
  type Load = Awaited<ReturnType<typeof load>>;
  const keyFor = (of: RefundOf, l: { id: string; party: string }, n = 1) => (of === 'closure' ? `${refundKey(l.party, l.id)}${n > 1 ? `:${n}` : ''}` : closedRefundKey(l.id));
  async function refund(key: string, party: string, state: keyof typeof TO): Promise<string> {
    const t = await app.services.transfers.create({ idempotencyKey: key, kind: 'refund', fromPartyId: party, amount }, NOW);
    await apply(t.id, TO[state]);
    return t.id;
  }
  const words = (state: keyof typeof TO, id: string) => (state === 'settled' ? `A refund of this load was made (${id})` : `A refund of this load is under way (${id})`);
  const again = (id: string) => call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-4');
  const proposed = async (journalId: string): Promise<string> => {
    const p = await proposeAny(journalId);
    expect(p.status, JSON.stringify(body(p))).toBe(201);
    return body(p)['id'] as string;
  };

  it.each(under(['created', 'submitted', 'settled']))("the refund of the $of is $state: a proposal and an execution are refused, nothing is posted and the approval stays", async ({ of, steps, state }) => {
    const l = await load(steps);
    const journalId = l.journal(steps[0]);
    const early = await proposed(journalId);
    const refundId = await refund(keyFor(of, l), l.party, state);
    const before = await balances();
    expectRefused(await proposeAny(journalId), words(state, refundId));
    expectRefused(await approveTwice(early), words(state, refundId));
    expectRefused(await again(early), words(state, refundId));
    expect(await reversalsOf(journalId)).toBe(0);
    expect(await balances()).toEqual(before);
    expect(await app.services.approvals.get(early)).toMatchObject({ status: 'approved', approvals: 2 });
    expect((await app.services.audit.list(`journal:${journalId}`)).filter((e) => e.action === 'ledger_correction.execute')).toHaveLength(0);
  });

  it.each(under(['failed', 'cancelled']))("the refund of the $of ended $state: a proposal is accepted, and the approval refused before posts once", async ({ of, steps, state }) => {
    const l = await load(steps);
    const journalId = l.journal(steps[0]);
    const early = await proposed(journalId);
    const refundId = await refund(keyFor(of, l), l.party, 'created');
    expectRefused(await approveTwice(early), words('created', refundId));
    await apply(refundId, TO[state]);
    await proposed(journalId);
    for (let i = 0; i < 2; i += 1) expect((await again(early)).status).toBe(200);
    expect(await reversalsOf(journalId)).toBe(1);
  });

  it.each([['the settle of a card load', ['settle'], 'settle', 'closure'], ['the hold of an ACH load', ['hold', 'release'], 'hold', 'closure'], ['the release of an ACH load', ['hold', 'release'], 'release', 'closure'], ['the booking of a refused load', ['closed'], 'closed', 'closed member'], ['the hold of a refused load', ['hold', 'closed'], 'hold', 'closed member']] as const)('%s and every correction in its line are judged by the load', async (_name, steps, step, of) => {
    const l = await load(steps);
    // The hold is corrected after the release over it.
    if (step === 'hold' && of === 'closure') await correctIt(l.journal('release'));
    const out = await correctIt(l.journal(step));
    const back = await correctIt(out);
    const refundId = await refund(keyFor(of, l), l.party, 'submitted');
    expectRefused(await proposeAny(back), words('submitted', refundId));
    await apply(refundId, ['fail']);
    const outAgain = await correctIt(back);
    const next = of === 'closure' ? await refund(keyFor(of, l, 2), l.party, 'settled') : undefined;
    if (next) expectRefused(await proposeAny(outAgain), words('settled', next));
    expect(await reversalsOf(outAgain)).toBe(0);
  });

  it.each(['hold', 'release'] as const)('the %s of a refunded ACH load is refused at the first correction', async (step) => {
    const l = await load(['hold', 'release']);
    const refundId = await refund(keyFor('closure', l), l.party, 'settled');
    expectRefused(await proposeAny(l.journal(step)), words('settled', refundId));
  });

  it('a refund under a numbered key counts, beside earlier ones that were cancelled', async () => {
    const l = await load(['settle']);
    for (const n of [1, 2]) await refund(keyFor('closure', l, n), l.party, 'cancelled');
    const early = await proposed(l.journal('settle'));
    const refundId = await refund(keyFor('closure', l, 3), l.party, 'submitted');
    expectRefused(await proposeAny(l.journal('settle')), words('submitted', refundId));
    expectRefused(await approveTwice(early), words('submitted', refundId));
  });

  it('a refund of another load, and one of another member, hold nothing back', async () => {
    const l = await load(['settle']);
    const other: Load = await load(['settle']);
    await refund(keyFor('closure', { id: other.id, party: l.party }), l.party, 'settled');
    await refund(keyFor('closed member', other), l.party, 'settled');
    await refund(keyFor('closure', { id: l.id, party: other.party }), other.party, 'settled');
    await correctIt(l.journal('settle'));
    expect(await reversalsOf(l.journal('settle'))).toBe(1);
  });

  it.each(FLOWS)("the correction of the refund of the $of that was made leaves its load closed for correction", async ({ of, steps }) => {
    const l = await load(steps);
    const key = keyFor(of, l);
    const refundId = await refund(key, l.party, 'settled');
    const paid = await app.services.ledger.post({ idempotencyKey: `${key}:settle`, kind: 'refund', transferId: refundId, postings: legs });
    await correctIt(paid.id);
    expectRefused(await proposeAny(l.journal(steps[0])), words('settled', refundId));
  });
});

describe('a correction that takes from a wallet is posted only while the wallet holds it (T-2150)', () => {
  const AMOUNT = 700n;
  type Cur = 'ILS' | 'USD';
  const wallet = (currency: Cur = 'ILS') => app.services.accounts.memberAccount(uuidv7(), 'wallet', currency);
  const leg = (accountId: string, amountMinor: bigint, currency: Cur = 'ILS') => ({ accountId, currency, amountMinor });
  let n = 0;
  const move = (postings: ReturnType<typeof leg>[], kind = 'adjustment') => app.services.ledger.post({ idempotencyKey: `t2150-${++n}-move`, kind, postings });
  /** What the wallet holds: its account is credit-normal. */
  const holds = async (id: string, currency: Cur = 'ILS') => -(await app.services.ledger.balance(id, currency));
  const spend = (id: string, amount: bigint, currency: Cur = 'ILS') => move([leg(id, amount, currency), leg(currency === 'ILS' ? acct.ils3 : acct.usd2, -amount, currency)]);
  const give = (id: string, amount: bigint, currency: Cur = 'ILS') => spend(id, -amount, currency);
  const approve = (id: string, who: string) => call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, who);
  const entries = async (journalId: string) => (await app.services.audit.list(`journal:${journalId}`)).filter((e) => e.action === 'ledger_correction.execute').length;
  /** A card hold that was released, so the release gave the wallet the amount; correcting the release takes it back. */
  async function released() {
    const [mine, pending] = [await wallet(), await app.services.accounts.memberAccount(uuidv7(), 'pending', 'ILS')];
    const key = `jit:t2150-${++n}`;
    await app.services.ledger.post({ idempotencyKey: key, kind: 'auth_hold', postings: [leg(mine, AMOUNT), leg(pending, -AMOUNT)] });
    const release = await app.services.ledger.post({ idempotencyKey: `${key}:end`, kind: 'auth_release', postings: [leg(pending, AMOUNT), leg(mine, -AMOUNT)] });
    // The hold took the amount from a wallet that held nothing, and the release gave it back: the wallet starts empty.
    expect(await holds(mine)).toBe(0n);
    return { mine, pending, journalId: release.id };
  }
  /** A request with its first approval, so the next one is the second. */
  async function oneApproval(journalId: string): Promise<string> {
    const p = await proposeAny(journalId);
    expect(p.status, JSON.stringify(body(p))).toBe(201);
    const id = body(p)['id'] as string;
    expect((await approve(id, 'fin-2')).status).toBe(200);
    return id;
  }
  const expectShort = (r: { status: number; body?: unknown }) => {
    expect(r.status).toBe(422);
    expect(body(r)).toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
    expect(JSON.stringify(body(r))).toContain('The wallet no longer holds the amount');
  };
  /** The posted reversal's sum per currency. */
  const sums = async (r: { body?: unknown }) => {
    const { journalId } = body(r)['reversal'] as { journalId: string };
    const rows = await db.query<{ currency: string; n: string }>('select currency::text as currency, sum(amount_minor)::text as n from ledger.posting where journal_id = $1 group by 1 order by 1', [journalId]);
    return rows.rows.map((x) => [x.currency, BigInt(x.n)]);
  };

  it.each([['the wallet full', 5_000n], ['exactly the amount', AMOUNT]] as const)('with %s the correction of a released hold is posted', async (_name, held) => {
    const f = await released();
    await give(f.mine, held);
    const id = await oneApproval(f.journalId);
    const done = await approve(id, 'fin-3');
    expect(done.status, JSON.stringify(body(done))).toBe(200);
    expect(await holds(f.mine)).toBe(held - AMOUNT);
    expect(await sums(done)).toEqual([['ILS', 0n]]);
    expect([await reversalsOf(f.journalId), await entries(f.journalId)]).toEqual([1, 1]);
  });

  it('with one minor unit less than the amount it is refused, nothing is posted and the request stays open; it posts once the money is back', async () => {
    const f = await released();
    await give(f.mine, AMOUNT);
    const id = await oneApproval(f.journalId);
    await spend(f.mine, 1n);
    const pending = await holds(f.pending);
    for (let i = 0; i < 2; i += 1) expectShort(await approve(id, 'fin-3'));
    expect([await holds(f.mine), await holds(f.pending)]).toEqual([AMOUNT - 1n, pending]);
    expect([await reversalsOf(f.journalId), await entries(f.journalId)]).toEqual([0, 0]);
    expect(await app.services.approvals.get(id)).toMatchObject({ status: 'awaiting_second_approval', approvals: 1 });

    await give(f.mine, 1n);
    const done = await approve(id, 'fin-3');
    expect(done.status, JSON.stringify(body(done))).toBe(200);
    expect(body(done)).toMatchObject({ status: 'approved', approvals: 2 });
    expect(await holds(f.mine)).toBe(0n);
    expect(await sums(done)).toEqual([['ILS', 0n]]);
    expect([await reversalsOf(f.journalId), await entries(f.journalId)]).toEqual([1, 1]);
  });

  it('a refused request can be rejected', async () => {
    const f = await released();
    const id = await oneApproval(f.journalId);
    expectShort(await approve(id, 'fin-3'));
    const rejected = await call('POST', `/v1/admin/ledger-corrections/${id}/reject`, { reason: 'the money was spent' }, 'fin-3');
    expect(rejected.status, JSON.stringify(body(rejected))).toBe(200);
    expect(body(rejected)).toMatchObject({ status: 'rejected' });
    expect(await reversalsOf(f.journalId)).toBe(0);
  });

  it('a request approved before, with no reversal yet, is refused the same way and posts once the wallet holds the amount', async () => {
    const f = await released();
    const { id } = await app.services.approvals.request({ kind: 'ledger_correction', subject: `ledger-correction:t2150-${++n}`, scope: 'platform', requestedBy: { partyId: staffOf(db, 'fin-1').staffId, role: 'finance' }, payload: { journalId: f.journalId, reason: 'posted twice' } }, NOW);
    for (const who of ['fin-2', 'fin-3']) await app.services.approvals.decide(id, { partyId: (await staffFor(db, who, ['finance'], { key: privateKey, now: NOW })).staffId, role: 'finance' }, 'approve', NOW, { expectedKind: 'ledger_correction' });
    expectShort(await approve(id, 'fin-4'));
    expect(await reversalsOf(f.journalId)).toBe(0);
    await give(f.mine, AMOUNT);
    expect((await approve(id, 'fin-4')).status).toBe(200);
    expect([await reversalsOf(f.journalId), await holds(f.mine)]).toEqual([1, 0n]);
  });

  it('a correction that only gives to the wallet is posted at a zero balance', async () => {
    const mine = await wallet();
    await give(mine, AMOUNT);
    const sent = await move([leg(mine, AMOUNT), leg(acct.ils3, -AMOUNT)]);
    expect(await holds(mine)).toBe(0n);
    const done = await approve(await oneApproval(sent.id), 'fin-3');
    expect(done.status, JSON.stringify(body(done))).toBe(200);
    expect(await holds(mine)).toBe(AMOUNT);
    expect(await sums(done)).toEqual([['ILS', 0n]]);
  });

  it('a journal in two currencies is corrected only when each wallet holds its amount', async () => {
    const [ils, usd] = [await wallet('ILS'), await wallet('USD')];
    const j = await move([leg(acct.ils3, AMOUNT), leg(ils, -AMOUNT), leg(acct.usd2, 90n, 'USD'), leg(usd, -90n, 'USD')], 'fx');
    await spend(usd, 1n, 'USD');
    const id = await oneApproval(j.id);
    expectShort(await approve(id, 'fin-3'));
    expect([await holds(ils), await holds(usd, 'USD'), await reversalsOf(j.id)]).toEqual([AMOUNT, 89n, 0]);
    await give(usd, 1n, 'USD');
    const done = await approve(id, 'fin-3');
    expect(done.status, JSON.stringify(body(done))).toBe(200);
    expect([await holds(ils), await holds(usd, 'USD')]).toEqual([0n, 0n]);
    expect(await sums(done)).toEqual([['ILS', 0n], ['USD', 0n]]);
  });
});

describe('GET /v1/admin/ledger-corrections (T-1808)', () => {
  const list = (query = '', roles = ['finance']) => call('GET', `/v1/admin/ledger-corrections${query}`, undefined, 'fin-9', roles);
  const page = async (query = '') => {
    const r = await list(query);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body as { items: { id: string; status: string }[]; nextCursor?: string };
  };
  const pages = async (query = '') => {
    const out = [await page(`?${query}`)];
    while (out.at(-1)!.nextCursor && out.length < 20) out.push(await page(`?${query}&cursor=${out.at(-1)!.nextCursor}`));
    return out;
  };
  const counts = async () =>
    (await db.query(`select (select count(*) from ledger.journal)::int as journals, (select count(*) from ledger.posting)::int as postings, (select coalesce(json_agg(b order by b.account_id), '[]') from ops.account_balance b)::text as balances,
        (select json_agg(r order by r.id) from ops.approval_request r)::text as requests`)).rows[0];
  /** One correction in each state, the newest first: open, lapsed (its time is past and no decision came), expired, rejected, approved. */
  const ids: Record<'open' | 'lapsed' | 'expired' | 'rejected' | 'approved', string> = { open: '', lapsed: '', expired: '', rejected: '', approved: '' };
  let journalOfApproved: string;

  beforeAll(async () => {
    let minute = 0;
    for (const state of ['open', 'lapsed', 'expired', 'rejected', 'approved'] as const) {
      const jid = await journal(`list-${state}`);
      const id = (ids[state] = body(await propose(jid, `key-list-${state}`, 'fin-1', `why ${state}`))['id'] as string);
      await db.query('update ops.approval_request set created_at = $2 where id = $1', [id, new Date(NOW.getTime() + 60_000 * (10 - minute++))]);
      if (state === 'lapsed') await db.query('update ops.approval_request set expires_at = $2 where id = $1', [id, NOW]);
      if (state === 'expired') await app.services.approvals.expire(id, NOW);
      if (state === 'rejected') await call('POST', `/v1/admin/ledger-corrections/${id}/reject`, { reason: 'no' }, 'fin-2');
      if (state === 'approved') {
        journalOfApproved = jid;
        for (const who of ['fin-2', 'fin-3']) await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, who);
      }
    }
    // Another kind of approval, newer than all of them.
    await app.services.approvals.request({ kind: 'fx_rate', subject: 'not-a-correction', scope: 'platform', requestedBy: { partyId: uuidv7(), role: 'finance' }, payload: { journalId: uuidv7(), reason: 'x' } }, new Date(NOW.getTime() + 3_600_000));
  });

  it('lists every state newest first with its status, the approved one with its reversal, and changes nothing', async () => {
    const before = await counts();
    const items = (await page()).items.slice(0, 5);
    expect(items.map((c) => [c.id, c.status])).toEqual([[ids.open, 'awaiting_second_approval'], [ids.lapsed, 'expired'], [ids.expired, 'expired'], [ids.rejected, 'rejected'], [ids.approved, 'approved']]);
    expect(items[0]).toEqual({ id: ids.open, journalId: expect.any(String), reason: 'why open', status: 'awaiting_second_approval', approvals: 0, required: 2, requestedBy: staffOf(db, 'fin-1').staffId, expiresAt: expect.any(String) });
    const reversal = await db.query<{ id: string }>('select id from ledger.journal where reverses_id = $1', [journalOfApproved]);
    expect(items[4]).toMatchObject({ journalId: journalOfApproved, approvals: 2, reversal: { journalId: reversal.rows[0]!.id, effectiveAt: NOW.toISOString(), totals: [{ currency: 'USD', minor: '0' }, { currency: 'ILS', minor: '0' }] } });
    // The same body as the approval of it answered.
    expect(items[4]).toEqual((await call('POST', `/v1/admin/ledger-corrections/${ids.approved}/approve`, undefined, 'fin-3')).body);
    expect(await counts()).toEqual(before);
  });

  it('the status filter gives that status only: a lapsed request is expired, not open', async () => {
    const want = { awaiting_second_approval: [ids.open], expired: [ids.lapsed, ids.expired], rejected: [ids.rejected], approved: [ids.approved], pending: [] };
    for (const [status, mine] of Object.entries(want)) {
      const items = (await pages(`status=${status}`)).flatMap((p) => p.items);
      expect(items.every((c) => c.status === status), status).toBe(true);
      expect(items.filter((c) => Object.values(ids).includes(c.id)).map((c) => c.id), status).toEqual(mine);
    }
    for (const bad of ['open', '', 'APPROVED']) expect((await list(`?status=${bad}`)).status, bad).toBe(422);
  });

  it('pages 50 at a time with no gap and no repeat, requests of one instant included', async () => {
    const made: string[] = [];
    const at = new Date(NOW.getTime() + 7_200_000);
    for (let i = 0; i < 110; i++) made.push((await app.services.approvals.request({ kind: 'ledger_correction', subject: `ledger-correction:burst-${i}`, scope: 'platform', requestedBy: { partyId: uuidv7(), role: 'finance' }, payload: { journalId: uuidv7(), reason: 'burst' } }, at)).id);
    const total = (await db.query<{ n: number }>(`select count(*)::int as n from ops.approval_request where kind = 'ledger_correction'`)).rows[0]!.n;
    const all = await pages();
    expect(all.slice(0, 2).map((p) => p.items.length)).toEqual([50, 50]);
    const seen = all.flatMap((p) => p.items.map((c) => c.id));
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
    expect(seen.slice(0, 110)).toEqual(made.sort().reverse());

    const cursor = all[0]!.nextCursor!;
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const mine = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as object;
    for (const c of ['nope', `${cursor}x`, enc(null), enc({ ...mine, id: 'x' }), enc({ ...mine, at: '+275760-09-13T00:00:00.000Z' }), enc({ ...mine, at: '2026' }), enc({ ...mine, at: 5 })]) expect((await list(`?cursor=${c}`)).status, c).toBe(422);
    expect((await list(`?status=approved&cursor=${cursor}`)).status).toBe(422); // given for the unfiltered list
  });

  it('is for the finance role: another staff role and a member are 403, no token is 401', async () => {
    for (const role of ['admin', 'compliance', 'ops', 'support']) expect((await call('GET', '/v1/admin/ledger-corrections', undefined, `r-${role}`, [role])).status, role).toBe(403);
    const member = await app.services.tokens.issue({ partyId: await signedUp(app.services.identity, uuidv7()), roles: ['member'], deviceId: 'd1' });
    const as = (headers: Record<string, string>) => dispatch(app, { method: 'GET', url: '/v1/admin/ledger-corrections', headers, rawBody: '', now: NOW });
    expect((await as({ authorization: `Bearer ${member.accessToken}` })).status).toBe(403);
    expect((await as({})).status).toBe(401);
  });
});

describe('one person approves their own proposal outside production (T-2322)', () => {
  it('refused where two people are needed; in staging one approval posts the reversal, a repeat posts no second, and the audit says so', async () => {
    const jid = await journal('orig-own-2322');
    const id = body(await propose(jid, 'key-own-2322'))['id'] as string;
    const approve = () => call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, 'fin-1');
    const own = await approveOwn(app, db, approve);
    expect(own).toMatchObject({ alone: [403, 403, 403], done: { status: 200, body: { status: 'approved', reversal: { journalId: expect.any(String) } } }, audited: ['ledger_correction.execute'] });
    // Approved now: the proposer's repeat is refused where two are needed, and in staging answers the same reversal.
    const again = await approveOwn(app, db, approve);
    expect(again).toMatchObject({ alone: [403, 403, 403], done: { status: 200, body: { reversal: (own.done.body as { reversal: object }).reversal } }, audited: [] });
    expect((await db.query('select 1 from ledger.journal where reverses_id = $1', [jid])).rowCount).toBe(1);
  });

  // An approval that stands without its reversal: the approval is committed, the posting comes with a later repeat (T-2150).
  it.each([
    ['the proposer approved and another finance person\'s repeat posts it', ['fin-1'], 'fin-2', true],
    ['two others approved and the proposer\'s repeat posts it', ['fin-2', 'fin-3'], 'fin-1', false],
    ['another person approved, then the proposer, and a third person\'s repeat posts it', ['fin-2', 'fin-1'], 'fin-3', true],
  ])('%s: the entry says who approved, not who repeated', async (name, approvers, repeats, own) => {
    const jid = await journal(`orig-repeat-${name}`);
    const id = body(await propose(jid, `key-repeat-${approvers.join('-')}`))['id'] as string;
    stateDeployment(app, 'staging');
    try {
      for (const who of approvers) await app.services.approvals.decide(id, { partyId: staffOf(db, who).staffId, role: 'finance' }, 'approve', NOW, { expectedKind: 'ledger_correction' });
      expect((await call('POST', `/v1/admin/ledger-corrections/${id}/approve`, undefined, repeats)).status).toBe(200);
    } finally {
      stateDeployment(app, undefined);
    }
    const [entry] = (await app.services.audit.list(`journal:${jid}`)).filter((e) => e.action === 'ledger_correction.execute');
    expect([entry!.actorId, entry!.payload?.['approvedOwnProposal']]).toEqual([staffOf(db, repeats).staffId, own ? true : undefined]);
  });
});
