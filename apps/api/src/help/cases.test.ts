// T-1857 (REQ-MKT-001): a member's help case and its messages through the concierge port, on PGlite and the simulator.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { ConciergeError, ConciergeSimulator, fixedClock, type ConciergePort } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { HelpCases } from './cases.ts';

let db: TestDatabase;
let sim: ConciergeSimulator;
let now: Date;
const inputs: { op: string; input: unknown; key: string }[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => db.close());
beforeEach(() => {
  now = new Date('2026-12-10T09:00:00Z');
  sim = new ConciergeSimulator(fixedClock());
  // One database for the file: each test's partner ids must be its own.
  freshSimulatorIds([sim]);
  inputs.length = 0;
});
afterEach(() => vi.restoreAllMocks());

/** The simulator, recording what leaves; `over` replaces a method. */
function port(over: Partial<ConciergePort> = {}): ConciergePort {
  return {
    openCase: (input, key) => (inputs.push({ op: 'open', input, key }), sim.openCase(input, key)),
    addMessage: (caseId, text, key) => (inputs.push({ op: 'add', input: text, key }), sim.addMessage(caseId, text, key)),
    getCase: (caseId) => sim.getCase(caseId),
    ...over,
  };
}
const service = (p: ConciergePort = port(), on = true): HelpCases =>
  new HelpCases({ db, port: p, provider: 'simulator', market: 'IL', flags: new StaticFlags(undefined, { 'concierge.partner': on }), clock: () => now });
const help = (message = 'Where is my card?') => ({ kind: 'help', message });
const partnerCases = (): number => (sim as unknown as { cases: Map<string, unknown> }).cases.size;
const rows = async (member: string) => (await db.query<{ id: string; state: string }>('select id, state from ops.help_case where member_party_id = $1', [member])).rows;
const partnerId = async (rowId: string) =>
  (await db.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = 'help_case' and entity_id = $1`, [rowId])).rows[0]!.external_id;

describe('T-1857 HelpCases', () => {
  it('opens once per key, the partner id only in ops.external_ref', async () => {
    const [s, m] = [service(), uuidv7()];
    const a = await s.open(m, help(), 'key-open-1');
    const b = await s.open(m, help(), 'key-open-1');
    expect(b).toEqual(a);
    expect(a.status).toBe('open');
    expect(partnerCases()).toBe(1);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]!.key).toBe(a.caseId);
    const row = (await db.query('select * from ops.help_case where id = $1', [a.caseId])).rows[0];
    expect(JSON.stringify(row)).not.toContain(await partnerId(a.caseId));
    expect(await s.list(m)).toEqual([a]);
  });

  it('a crash before the partner answered is finished by the same key with one partner case', async () => {
    const m = uuidv7();
    const lost = service(port({ openCase: async (i, k) => { await sim.openCase(i, k); throw new Error('connection reset'); } }));
    await expect(lost.open(m, help(), 'key-lost-1')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await rows(m))[0]!.state).toBe('opening');
    const done = await service().open(m, help(), 'key-lost-1');
    expect(done.status).toBe('open');
    expect(await rows(m)).toHaveLength(1);
    expect(partnerCases()).toBe(1);
  });

  it('the key with another body is a conflict', async () => {
    const [s, m] = [service(), uuidv7()];
    await s.open(m, help(), 'key-body-1');
    await expect(s.open(m, help('Another question'), 'key-body-1')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(s.open(m, { kind: 'travel', message: help().message }, 'key-body-1')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const c = (await s.list(m))[0]!;
    await s.addMessage(m, c.caseId, 'one', 'key-msg-body');
    await expect(s.addMessage(m, c.caseId, 'two', 'key-msg-body')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it('the partner input holds our id, kind, text and language and nothing else, asserted key by key', async () => {
    const [s, m, he] = [service(), uuidv7(), uuidv7()];
    await s.open(m, help(), 'key-input-1');
    expect(Object.keys(inputs[0]!.input as object).sort()).toEqual(['kind', 'locale', 'memberId', 'summary']);
    expect(inputs[0]!.input).toEqual({ kind: 'help', memberId: m, summary: 'Where is my card?', locale: 'en' });
    await db.query(
      `insert into legal.document_version (doc_key, version, title_en, title_he, body_en, body_he, hash, material, published_by, effective_at, published_at) values ('terms', 1, 't', 't', 'b', 'b', 'h', false, $1, $2, $2)`,
      [uuidv7(), now],
    );
    await db.query(
      `insert into legal.consent (id, party_id, doc_key, version, hash, device_id, ip, locale, accepted_at) values ($1, $2, 'terms', 1, 'h', 'd', '192.0.2.1', 'he', $3)`,
      [uuidv7(), he, now],
    );
    await s.open(he, help(), 'key-input-2');
    expect(inputs[1]!.input).toMatchObject({ locale: 'he' });
  });

  it('a card number is masked before it leaves', async () => {
    const [s, m] = [service(), uuidv7()];
    const c = await s.open(m, help('  Card 4111 1111 1111 1234\nis lost\u0007  '), 'key-pan-1');
    expect(inputs[0]!.input).toMatchObject({ summary: 'Card ****1234 is lost' });
    await s.addMessage(m, c.caseId, 'again 4111-1111-1111-1234, 41111111\u200B11111234 and ４１１１１１１１１１１１１２３４', 'key-pan-msg');
    expect(inputs[1]!.input).toBe('again ****1234, ****1234 and ****1234');
    await s.addMessage(m, c.caseId, 'order 123456789012', 'key-pan-short');
    expect(inputs[2]!.input).toBe('order 123456789012');
    for (const bad of ['', '  \n ', 'x'.repeat(501)]) await expect(s.addMessage(m, c.caseId, bad, 'key-pan-bad')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await s.addMessage(m, c.caseId, 'x'.repeat(500), 'key-pan-max');
  });

  it('medical and emergency kinds are refused', async () => {
    const [s, m] = [service(), uuidv7()];
    for (const kind of ['medical', 'emergency', 'other']) {
      await expect(s.open(m, { kind, message: 'hi' }, `key-kind-${kind}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    expect(inputs).toHaveLength(0);
    expect(await rows(m)).toHaveLength(0);
  });

  it("another member's case is NOT_FOUND for every method", async () => {
    const [s, m, other] = [service(), uuidv7(), uuidv7()];
    const c = await s.open(m, help(), 'key-own-1');
    await expect(s.get(other, c.caseId)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(s.addMessage(other, c.caseId, 'hi', 'key-own-2')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(s.get(m, 'not-a-uuid')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await s.list(other)).toEqual([]);
    // The same key belongs to each member separately.
    expect((await s.open(other, help(), 'key-own-1')).caseId).not.toBe(c.caseId);
  });

  it('a fourth open case and the 21st message are LIMIT_EXCEEDED', async () => {
    const [s, m] = [service(), uuidv7()];
    const first = await s.open(m, help(), 'key-limit-1');
    await s.open(m, help(), 'key-limit-2');
    const third = await s.open(m, help(), 'key-limit-3');
    await expect(s.open(m, help(), 'key-limit-4')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(await rows(m)).toHaveLength(3);
    for (let i = 0; i < 20; i++) await s.addMessage(m, i % 2 ? first.caseId : third.caseId, `note ${i}`, `key-note-${i}`);
    await expect(s.addMessage(m, first.caseId, 'one more', 'key-note-20')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    // A replay of an accepted message is not counted again, and the window moves.
    await s.addMessage(m, first.caseId, 'note 1', 'key-note-1');
    now = new Date(now.getTime() + 3_600_001);
    await s.addMessage(m, first.caseId, 'one more', 'key-note-20');
    // A case the partner resolved no longer counts, read or not.
    sim.resolve(await partnerId(first.caseId), 'done');
    expect((await s.open(m, help(), 'key-limit-4')).status).toBe('open');
  });

  /** A service whose partner is unreachable while `down.now` is true. */
  function flaky(): { s: HelpCases; down: { now: boolean } } {
    const down = { now: true };
    const s = service(port({ openCase: (i, k) => (inputs.push({ op: 'open', input: i, key: k }), sim.openCase(down.now ? { ...i, summary: 'OUTAGE' } : i, k)) }));
    return { s, down };
  }
  const later = (ms: number): void => void (now = new Date(now.getTime() + ms));
  const MINUTES_10 = 600_000;

  it('a case still opening counts toward the three for 10 minutes only', async () => {
    const [{ s, down }, m] = [flaky(), uuidv7()];
    for (const k of ['key-wait-1', 'key-wait-2', 'key-wait-3']) await expect(s.open(m, help(), k)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    down.now = false;
    later(MINUTES_10 - 1);
    await expect(s.open(m, help(), 'key-wait-4')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    later(1);
    expect((await s.open(m, help(), 'key-wait-4')).status).toBe('open');
  });

  it('a case left opening is not finished past three others, until one of them is resolved', async () => {
    const [{ s, down }, m] = [flaky(), uuidv7()];
    await expect(s.open(m, help(), 'key-old-0')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    down.now = false;
    later(MINUTES_10);
    const others = [];
    for (const k of ['key-new-1', 'key-new-2', 'key-new-3']) others.push(await s.open(m, help(), k));
    inputs.length = 0;
    await expect(s.open(m, help(), 'key-old-0')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(inputs).toHaveLength(0);
    sim.resolve(await partnerId(others[0]!.caseId), 'done');
    expect((await s.open(m, help(), 'key-old-0')).status).toBe('open');
  });

  it('a case left opening still finishes with its own key at the limit, never counting against itself', async () => {
    const [{ s, down }, m] = [flaky(), uuidv7()];
    await expect(s.open(m, help(), 'key-self-0')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    down.now = false;
    await s.open(m, help(), 'key-self-1');
    await s.open(m, help(), 'key-self-2');
    expect((await s.open(m, help(), 'key-self-0')).status).toBe('open');
  });

  it('a case being finished after 10 minutes holds its place while the partner answers', async () => {
    const [{ s, down }, m] = [flaky(), uuidv7()];
    await expect(s.open(m, help(), 'key-hold-0')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    down.now = false;
    later(MINUTES_10);
    await s.open(m, help(), 'key-hold-1');
    await s.open(m, help(), 'key-hold-2');
    let meanwhile: unknown;
    const slow = service(port({ openCase: async (i, k) => { meanwhile = await s.open(m, help(), 'key-hold-3').catch((e: unknown) => e); return sim.openCase(i, k); } }));
    expect((await slow.open(m, help(), 'key-hold-0')).status).toBe('open');
    expect(meanwhile).toMatchObject({ code: 'LIMIT_EXCEEDED' });
  });

  it('flag off refuses new cases and messages and keeps reads', async () => {
    const m = uuidv7();
    const c = await service().open(m, help(), 'key-flag-1');
    const off = service(port(), false);
    await expect(off.open(m, help(), 'key-flag-2')).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    await expect(off.addMessage(m, c.caseId, 'hi', 'key-flag-3')).rejects.toMatchObject({ code: 'FEATURE_OFF' });
    expect(await off.list(m)).toHaveLength(1);
    expect((await off.get(m, c.caseId)).messages).toHaveLength(1);
  });

  it('an OUTAGE leaves the row in opening and the retry works', async () => {
    const m = uuidv7();
    await expect(service().open(m, help('OUTAGE now'), 'key-out-0')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    let down = true;
    const flaky = service(port({ openCase: (i, k) => sim.openCase(down ? { ...i, summary: 'OUTAGE' } : i, k) }));
    await expect(flaky.open(m, help(), 'key-out-1')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await rows(m)).map((r) => r.state)).toEqual(['opening', 'opening']);
    const waiting = (await flaky.list(m))[0]!;
    expect((await flaky.get(m, waiting.caseId)).messages).toEqual([]);
    await expect(flaky.addMessage(m, waiting.caseId, 'hi', 'key-out-2')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    down = false;
    expect((await flaky.open(m, help(), 'key-out-1')).status).toBe('open');
    expect(partnerCases()).toBe(1);
  });

  it('a resolved case shows the partner\'s reply and refuses a message', async () => {
    const [s, m] = [service(), uuidv7()];
    const c = await s.open(m, help(), 'key-res-1');
    sim.resolve(await partnerId(c.caseId), 'R'.repeat(5_000));
    const seen = await s.get(m, c.caseId);
    expect(seen.status).toBe('resolved');
    expect(seen.messages.map((x) => x.from)).toEqual(['member', 'partner']);
    expect(seen.messages[1]!.text).toBe('R'.repeat(2_000));
    expect((await rows(m))[0]!.state).toBe('resolved');
    await expect(s.addMessage(m, c.caseId, 'thanks', 'key-res-2')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    const closed = service(port({ getCase: async (id) => ({ ...(await sim.getCase(id)), status: 'closed' }) }));
    await expect(closed.addMessage(m, c.caseId, 'thanks', 'key-res-3')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(inputs.filter((i) => i.op === 'add')).toHaveLength(0);
  });

  it('no log line, audit entry or stored column holds message text', async () => {
    const lines: unknown[] = [];
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, k).mockImplementation((...a) => void lines.push(a));
    for (const out of [process.stdout, process.stderr]) vi.spyOn(out, 'write').mockImplementation((chunk) => (lines.push(String(chunk)), true));
    const [s, m] = [service(), uuidv7()];
    const c = await s.open(m, help('SENTINEL-OPEN words'), 'key-priv-1');
    await s.addMessage(m, c.caseId, 'SENTINEL-ADD words', 'key-priv-2');
    await s.get(m, c.caseId);
    // A partner error that repeats the text does not carry it on.
    const echo = service(port({ addMessage: async (_c, text) => { throw new ConciergeError('VALIDATION_FAILED', text); } }));
    const err = await echo.addMessage(m, c.caseId, 'SENTINEL-ERR words', 'key-priv-3').catch((e: Error) => e);
    expect(err).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(`${(err as Error).message} ${JSON.stringify(err)}`).not.toContain('SENTINEL');
    expect(JSON.stringify(lines)).not.toContain('SENTINEL');
    const tables = (await db.query<{ t: string }>(`select format('%I.%I', table_schema, table_name) as t from information_schema.tables where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')`)).rows;
    expect(tables.map((r) => r.t)).toContain('ops.help_case');
    for (const { t } of tables) expect((await db.query(`select 1 from ${t} x where x::text like '%SENTINEL%'`)).rows, t).toEqual([]);
  });
});
