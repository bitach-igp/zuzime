// T-1857 (REQ-MKT-001): a member's help case and its messages through the concierge port, on PGlite and the simulator.
// T-2131 (TST-MKT-001): message numbering and the hourly limit once old message markers have been purged.
import { createHash, randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger, Secret, uuidv7 } from '@zuz/domain';
import { ConciergeError, ConciergeSimulator, fixedClock, type ConciergePort } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import { purgeHelpMarkers } from '../ops/workflow-marker.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { HelpCases, type HelpCasesDeps } from './cases.ts';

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
  logged.length = 0;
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
const newPii = () => createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
const pii = newPii();
const logged: string[] = [];
const service = (p: ConciergePort = port(), on = true, over: Partial<HelpCasesDeps> = {}): HelpCases =>
  new HelpCases({ db, port: p, provider: 'simulator', market: 'IL', flags: new StaticFlags(undefined, { 'concierge.partner': on }), clock: () => now, pii, log: createLogger({ service: 'api', write: (l) => void logged.push(l) }), ...over });
const help = (message = 'Where is my card?') => ({ kind: 'help', message });
const later = (ms: number): void => void (now = new Date(now.getTime() + ms));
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
    await db.query(`insert into notify.preference (party_id, language) values ($1, 'en') on conflict (party_id) do update set language = 'en'`, [he]);
    await s.open(he, help(), 'key-input-3');
    expect(inputs[2]!.input).toMatchObject({ locale: 'en' });
  });

  it('a card number is masked before it leaves', async () => {
    const [s, m] = [service(), uuidv7()];
    const c = await s.open(m, help('  Card 4111 1111 1111 1111\nis lost\u0007  '), 'key-pan-1');
    expect(inputs[0]!.input).toMatchObject({ summary: 'Card ****1111 is lost' });
    let n = 0;
    const sent = async (text: string): Promise<unknown> => {
      later(3_600_001);
      await s.addMessage(m, c.caseId, text, `key-mask-${n++}`);
      return inputs.at(-1)!.input;
    };
    for (const [text, out] of [
      ['4111 1111 1111 1111', '****1111'],
      ['4111-1111-1111-1111', '****1111'],
      ['4111 - 1111 - 1111 - 1111', '****1111'],
      ['4111.1111.1111.1111', '****1111'],
      ['4111111111111111', '****1111'],
      ['3782 822463 10005', '****0005'],
      ['378282246310005 1234', '****0005 ****'],
      ['41111111\u200B11111111', '****1111'],
      ['４１１１１１１１１１１１１１１１', '****1111'],
      ['٤١١١ ١١١١ ١١١١ ١١١١', '****1111'],
      ['4111 1111 1111 1111 123', '****1111 ***'],
      ['4111111111111111123', '****1111***'],
      // A longer reading passes the check too: the card's own length wins.
      ['4111 1111 1111 1111 102', '****1111 ***'],
      ['3782822463100052006', '****0005****'],
      ['4111 1111 1111 1111 12/27 123', '****1111 **/** ***'],
      ['4111111111111111 exp 12/27 cvv ١٢٣', '****1111 exp **/** cvv ***'],
      ['item 1 4111 1111 1111 1111', 'item 1 ****1111'],
      // T-2179: groups of two or three, and other marks between the groups.
      ['41 11 11 11 11 11 11 11', '****1111'],
      ['411 111 111 111 111 1', '****1111'],
      ['411 111 111 111 1111', '****1111'],
      ['411-111-111-111-111-1', '****1111'],
      ['37 82 82 24 63 10 00 5', '****0005'],
      ['378 282 246 310 005', '****0005'],
      ['42 22 22 22 22 22 2', '****2222'],
      ['41.11.11.11.11.11.11.11', '****1111'],
      ['41/11/11/11/11/11/11/11', '****1111'],
      ['411, 111, 111, 111, 111, 1', '****1111'],
      ['41  11 11    11 11 11 11 11', '****1111'],
      ['41 11 11 11 11 11 11 11 12/27 123', '****1111 **/** ***'],
      ['4111/1111/1111/1111', '****1111'],
      ['4111 / 1111 / 1111 / 1111', '****1111'],
      ['4111\\1111\\1111\\1111', '****1111'],
      ['4111,1111,1111,1111', '****1111'],
      ['4111, 1111, 1111, 1111', '****1111'],
      ['4111·1111·1111·1111', '****1111'],
      ['4111        1111        1111        1111', '****1111'],
      ['４１１１／１１１１／１１１１／１１１１', '****1111'],
      ['٤١١١، ١١١١، ١١١١، ١١١١', '****1111'],
      // The same mark with and without a space, and digits written with thousands marks.
      ['411, 111,111, 111, 111, 1', '****1111'],
      ['4,111,111,111,111,111', '****1111'],
    ]) {
      expect(await sent(text!), text).toBe(out);
    }
    for (const kept of [
      '10.12.2026 - 20.12.2026',
      '050-123-4567 052-765-4321',
      '0501234567 0527654321',
      '+972 50 123 4567',
      '212-555-0147 646-555-0199',
      'IL62 0108 0000 0009 9999 999',
      'order 1234 5678 9012 3456',
      'order 1234567890123456',
      'order 123456789012',
      // T-2179: dates, times, amounts, phones and references. Several of these pass the check digit when read straight through.
      '10/12/2026 - 20/12/2026',
      '31.12.26, 30.12.26, 29.12.28',
      '31/12/26, 30/12/26, 29/12/28',
      '09.00 10.30, 11.00 12.15, 13.00 14.45',
      '1,250.00, 3,400.50, 12,999.90',
      '543 216 58 76 527 688 43 21',
      '54 321 65 87 65 27 688',
      '050/123/4567, 052/765/4321',
      '+972-50-123-45-67, +972-52-765-43-21',
      'ref 450 123 4567892',
      'ref 4501234 567 892',
      // Each of these passes the check digit read straight through; no card starts with 0 or 1.
      '026251111, 039876541',
      '1000, 2000, 3000, 4000',
    ]) {
      expect(await sent(kept), kept).toBe(kept);
    }
    for (const bad of ['', '  \n ', 'x'.repeat(501)]) await expect(s.addMessage(m, c.caseId, bad, 'key-pan-bad')).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await sent('x'.repeat(500));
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

  it('the stored hashes are keyed, never a plain hash of the words', async () => {
    const m = uuidv7();
    const stored = async (svc: HelpCases, member: string, key: string): Promise<string[]> => {
      const message = 'yes';
      const c = await svc.open(member, help(message), `key-hash-${key}`);
      await svc.addMessage(member, c.caseId, message, `key-mark-${key}`);
      const a = (await db.query<{ request_hash: string }>('select request_hash from ops.help_case where id = $1', [c.caseId])).rows[0]!.request_hash;
      const marks = (await db.query<{ value: string }>('select value from ops.workflow_marker where subject_id = $1', [member])).rows.map((x) => x.value);
      const sha = (v: string) => createHash('sha256').update(v).digest('hex');
      for (const plain of [message, JSON.stringify(['help', message]), JSON.stringify([member, 'help', message]), JSON.stringify([c.caseId, message])]) expect([a, ...marks]).not.toContain(sha(plain));
      return [a, marks[0]!.length === 64 ? 'keyed' : 'short'];
    };
    const one = await stored(service(), m, 'a');
    const same = await stored(service(), m, 'b');
    const other = await stored(service(port(), true, { pii: newPii() }), m, 'c');
    const someoneElse = await stored(service(), uuidv7(), 'd');
    expect(same[0]).toBe(one[0]);
    expect(other[0]).not.toBe(one[0]);
    // The same words of another member give another value.
    expect(someoneElse[0]).not.toBe(one[0]);
    expect(one[1]).toBe('keyed');
  });

  it('a message marker changes with the key', async () => {
    const [m, key] = [uuidv7(), 'key-mark-1'];
    const c = await service().open(m, help(), 'key-mark-0');
    await service().addMessage(m, c.caseId, 'yes', key);
    await expect(service(port(), true, { pii: newPii() }).addMessage(m, c.caseId, 'yes', key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  const numbers = async (member: string, kind: 'help_message' | 'help_message_sent'): Promise<number[]> =>
    (await db.query<{ seq: number }>('select seq from ops.workflow_marker where kind = $1 and subject_id = $2 order by seq', [kind, member])).rows.map((r) => r.seq);

  /** Three open cases a millisecond apart, oldest first, with the partner's ids. */
  async function full(m: string): Promise<{ caseId: string; partner: string }[]> {
    const out = [];
    for (const k of ['key-full-1', 'key-full-2', 'key-full-3']) {
      later(1);
      const { caseId } = await service().open(m, help(), k);
      out.push({ caseId, partner: await partnerId(caseId) });
    }
    return out;
  }
  const failing = (bad: string, code: 'UNKNOWN_CASE' | 'PROVIDER_UNAVAILABLE'): ConciergePort =>
    port({ getCase: async (id) => { if (id === bad) throw new ConciergeError(code, id); return sim.getCase(id); } });

  it('one case the partner cannot answer for never stops the others being refreshed', async () => {
    const m = uuidv7();
    const [a, b] = await full(m);
    sim.resolve(b!.partner, 'done');
    expect((await service(failing(a!.partner, 'PROVIDER_UNAVAILABLE')).open(m, help(), 'key-full-4')).status).toBe('open');
  });

  it('a case the partner does not know is closed and stops counting; an outage closes nothing', async () => {
    const m = uuidv7();
    const [a] = await full(m);
    const down = service(port({ getCase: async () => { throw new ConciergeError('PROVIDER_UNAVAILABLE', 'down'); } }));
    await expect(down.open(m, help(), 'key-full-4')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect((await rows(m)).map((r) => r.state)).toEqual(['open', 'open', 'open']);
    const gone = service(failing(a!.partner, 'UNKNOWN_CASE'));
    expect((await gone.open(m, help(), 'key-full-4')).status).toBe('open');
    expect(await gone.get(m, a!.caseId)).toMatchObject({ status: 'closed', messages: [] });
    await expect(gone.addMessage(m, a!.caseId, 'hi', 'key-full-5')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });

  it("a partner case of another member is never read or written through this one", async () => {
    const [m, other] = [uuidv7(), uuidv7()];
    const c = await service().open(m, help(), 'key-mine-1');
    const theirs = service(port({ getCase: async (id) => ({ ...(await sim.getCase(id)), memberId: other }) }));
    await expect(theirs.addMessage(m, c.caseId, 'hi', 'key-mine-2')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await theirs.get(m, c.caseId)).toMatchObject({ status: 'closed', messages: [] });
    expect(inputs.filter((i) => i.op === 'add')).toHaveLength(0);
  });

  it('an answer that names no member changes nothing on our row, shows nothing and sends nothing (T-2179)', async () => {
    const m = uuidv7();
    const [a] = await full(m);
    const unnamed = service(port({ getCase: async (id) => ({ ...(await sim.getCase(id)), memberId: '', status: 'closed' }) }));
    expect(await unnamed.get(m, a!.caseId)).toMatchObject({ status: 'open', messages: [] });
    await expect(unnamed.addMessage(m, a!.caseId, 'hi', 'key-unnamed-1')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(unnamed.open(m, help(), 'key-unnamed-2')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect((await rows(m)).map((r) => r.state)).toEqual(['open', 'open', 'open']);
    expect(inputs.filter((i) => i.op === 'add')).toHaveLength(0);
    expect(await numbers(m, 'help_message')).toEqual([]);
    // The next answer that names the member is taken as before.
    await service().addMessage(m, a!.caseId, 'hi', 'key-unnamed-1');
    expect((await service().get(m, a!.caseId)).status).toBe('in_progress');
  });

  it('a partner id that belongs to another case never opens this one', async () => {
    const [m, other] = [uuidv7(), uuidv7()];
    const theirs = await service().open(other, help(), 'key-taken-1');
    const taken = await sim.getCase(await partnerId(theirs.caseId));
    await expect(service(port({ openCase: async () => taken })).open(m, help('SENTINEL words'), 'key-taken-2')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect((await rows(m)).map((r) => r.state)).toEqual(['opening']);
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0]!)).toMatchObject({ level: 'error', event: 'help_case_link_failed' });
    for (const secret of ['SENTINEL', m, other, theirs.caseId, taken.caseId, (await rows(m))[0]!.id]) expect(logged[0]).not.toContain(secret);
  });

  it('the answer to a sent message is length-capped', async () => {
    const m = uuidv7();
    const c = await service().open(m, help(), 'key-cap-1');
    const long = service(port({ addMessage: async () => ({ messageId: 'x', from: 'member', text: 'R'.repeat(5_000), at: now.toISOString() }) }));
    expect((await long.addMessage(m, c.caseId, 'hi', 'key-cap-2')).text).toBe('R'.repeat(2_000));
  });

  it('a crash after the partner id is stored is finished without asking the partner again', async () => {
    const m = uuidv7();
    const broken = { query: (t: string, p?: readonly unknown[]) => (t.includes("set state = 'open'") ? Promise.reject(new Error('gone')) : db.query(t, p)), transaction: db.transaction.bind(db) } as HelpCasesDeps['db'];
    await expect(service(port(), true, { db: broken }).open(m, help(), 'key-ref-1')).rejects.toThrow('gone');
    expect((await rows(m))[0]!.state).toBe('opening');
    inputs.length = 0;
    expect((await service().open(m, help(), 'key-ref-1')).status).toBe('open');
    expect(inputs).toHaveLength(0);
  });

  it('a delivered message is answered again, also once the case is resolved, and reaches the partner once', async () => {
    const m = uuidv7();
    const c = await service().open(m, help(), 'key-again-1');
    const first = await service().addMessage(m, c.caseId, 'hello', 'key-again-2');
    const lost = service(port({ addMessage: async () => { throw new ConciergeError('PROVIDER_UNAVAILABLE', 'down'); } }));
    await expect(lost.addMessage(m, c.caseId, 'not sent', 'key-again-3')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    sim.resolve(await partnerId(c.caseId), 'done');
    expect(await service().addMessage(m, c.caseId, 'hello', 'key-again-2')).toEqual(first);
    expect((await service().get(m, c.caseId)).messages.filter((x) => x.text === 'hello')).toHaveLength(1);
    await expect(service().addMessage(m, c.caseId, 'not sent', 'key-again-3')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    await expect(service().addMessage(m, c.caseId, 'changed', 'key-again-2')).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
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

  it('after old markers are purged the member writes on with no number taken twice, a kept key answers its first message, and the hourly limit holds', async () => {
    const m = uuidv7();
    const current = now;
    now = new Date('2025-10-01T09:00:00Z');
    const c = await service().open(m, help(), 'key-purge-0');
    await service().addMessage(m, c.caseId, 'old one', 'key-purge-1');
    await service().addMessage(m, c.caseId, 'old two', 'key-purge-2');
    now = current;
    const kept = await service().addMessage(m, c.caseId, 'kept', 'key-purge-3');
    expect(await purgeHelpMarkers(db, now, 100)).toBe(4);
    expect(await numbers(m, 'help_message')).toEqual([2]);
    await service().addMessage(m, c.caseId, 'next', 'key-purge-4');
    await service().addMessage(m, c.caseId, 'after', 'key-purge-5');
    expect(await numbers(m, 'help_message')).toEqual([2, 3, 4]);
    expect(await numbers(m, 'help_message_sent')).toEqual([2, 3, 4]);
    expect(await service().addMessage(m, c.caseId, 'kept', 'key-purge-3')).toEqual(kept);
    expect((await service().get(m, c.caseId)).messages.filter((x) => x.text === 'kept')).toHaveLength(1);
    expect(await numbers(m, 'help_message')).toEqual([2, 3, 4]);
    for (let i = 0; i < 17; i++) await service().addMessage(m, c.caseId, `note ${i}`, `key-purge-note-${i}`);
    await expect(service().addMessage(m, c.caseId, 'one more', 'key-purge-over')).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
  });

  it('a new message takes a number above every marker the member holds, so its second marker is written', async () => {
    const m = uuidv7();
    const c = await service().open(m, help(), 'key-high-0');
    await db.query(`insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ('help_message_sent', $1, 5, 'v', $2)`, [m, now]);
    await service().addMessage(m, c.caseId, 'hello', 'key-high-1');
    expect(await numbers(m, 'help_message')).toEqual([6]);
    expect(await numbers(m, 'help_message_sent')).toEqual([5, 6]);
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
