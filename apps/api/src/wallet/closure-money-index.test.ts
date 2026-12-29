// TST-WAL-011 (T-1344, REQ-WAL-011): the closure's money-in-flight check finds a member's incoming per-diem moves through a partial expression index
// on the recipient enrolment. The index exists and is valid, the real SQL (UNRESOLVED_PER_DIEM_SQL, imported) can use it and spells the index's
// expressions and predicate, and the answer of unresolvedPerDiemMoney is unchanged. The realistic plan on Postgres 16 with data comes from
// handoff/done/T-1344-per-diem-recipient-index.md.
import { existsSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { UNRESOLVED_PER_DIEM_SQL, UNRESOLVED_TOP_UP_SQL, unresolvedPerDiemMoney } from './closure.ts';
import { legKey, NOTE_PREFIX } from './per-diem-move.ts';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.close();
});

const NOW = new Date('2026-12-09T09:00:00Z');
const HASH = '0123456789abcdef';
const INDEX = 'transfer_per_diem_recipient_idx';

const indexDef = async (): Promise<{ indexdef: string; indisvalid: boolean } | undefined> => {
  const r = await db.query<{ indexdef: string; indisvalid: boolean }>(
    `select i.indexdef, x.indisvalid
       from pg_indexes i
       join pg_index x on x.indexrelid = (i.schemaname || '.' || i.indexname)::regclass
      where i.schemaname = 'ops' and i.tablename = 'transfer' and i.indexname = $1`,
    [INDEX],
  );
  return r.rows[0];
};

/** Lower case, no `o.` alias, no `::text` casts, `~~` read as `like`, whitespace collapsed: the two spellings of one predicate compare equal. */
const norm = (s: string): string =>
  s
    .replace(/\bo\./g, '')
    .replace(/::text\b/g, '')
    .replace(/ ~~ /g, ' like ')
    .replace(/[()]/g, (c) => ` ${c} `)
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

async function planOf(sql: string, params: unknown[]): Promise<string> {
  await db.query('set enable_seqscan = off');
  try {
    const r = await db.query<Record<string, string>>(`explain ${sql}`, params);
    return r.rows.map((row) => Object.values(row).join(' ')).join('\n');
  } finally {
    await db.query('reset enable_seqscan');
  }
}

const BINDS = (enrolments: string[], party: string): unknown[] => [enrolments, legKey('', 'out'), legKey('', 'in'), legKey('', 'undo'), party];

describe('transfer_per_diem_recipient_idx (TST-WAL-011)', () => {
  it('is a valid partial btree on split_part(note, \':\', 3) for per-diem first legs in every state', async () => {
    const r = await indexDef();
    expect(r).toBeDefined();
    const def = r?.indexdef ?? '';
    expect(def).toContain("USING btree (split_part(note, ':'::text, 3))");
    expect(def).toContain("kind = 'p2p'::text");
    expect(def).toContain('to_party_id IS NULL');
    expect(def).toContain('from_party_id IS NOT NULL');
    expect(def).toContain("note ~~ 'pdm1:%'::text");
    expect(def).not.toContain('state');
    expect(r?.indisvalid).toBe(true);
  });

  it('is named by the plan of UNRESOLVED_PER_DIEM_SQL, with an index condition on split_part, when sequential scans are off', async () => {
    const plan = await planOf(UNRESOLVED_PER_DIEM_SQL, BINDS([uuidv7(NOW)], uuidv7(NOW)));
    expect(plan).toContain(INDEX);
    expect(plan).toMatch(/Index Cond: \(?\(?split_part\(/);
  });

  it("the recipient arm of the constant spells each expression and predicate fragment of the index (read from pg_get_indexdef)", async () => {
    const def = (await indexDef())?.indexdef ?? '';
    const [, key, where] = /USING btree \((.*)\) WHERE \((.*)\)$/s.exec(def) ?? [];
    expect(key).toBeDefined();
    expect(where).toBeDefined();
    const fragments = [key!, ...where!.split(' AND ').map((f) => f.replace(/^\(+|\)+$/g, ''))].map(norm);
    // The arm is the `union all` branch that reads the recipient: the one holding split_part(o.note, ':', 3).
    const arm = UNRESOLVED_PER_DIEM_SQL.split(/\bunion all\b/i).find((a) => a.includes("split_part(o.note, ':', 3)"));
    expect(arm).toBeDefined();
    const text = norm(arm!);
    expect(fragments).toHaveLength(5);
    for (const f of fragments) expect(text).toContain(f);
    // The prefix is a literal from NOTE_PREFIX, never a bind parameter.
    expect(arm).toContain(`o.note like '${NOTE_PREFIX}%'`);
  });
});

describe('unresolvedPerDiemMoney reads the same rows through the constant (TST-WAL-011)', () => {
  let seq = 0;
  /** A per-diem first leg of someone else's move (`out`), in a state, naming `recipient`. */
  async function outLeg(senderParty: string, recipient: string, state: string): Promise<void> {
    seq += 1;
    const note = `${NOTE_PREFIX}${uuidv7(NOW)}:${recipient}:h=${HASH}`;
    await db.query(
      `insert into ops.transfer (id, idempotency_key, kind, from_party_id, to_party_id, note, amount_minor, currency, state, market, created_at, updated_at)
       values ($1, $2, 'p2p', $3, null, $4, 2500, 'USD', $5, 'IL', $6, $6)`,
      [uuidv7(NOW), `${legKey(`idx-${seq}-${uuidv7(NOW)}`, 'out')}`, senderParty, note, state, NOW],
    );
  }

  it('a recipient whose incoming first leg is created or pending_hold is unresolved; a failed one is ended; another member sees none of it', async () => {
    const sender = uuidv7(NOW);
    const [eCreated, eHold, eFailed, eOther] = [uuidv7(NOW), uuidv7(NOW), uuidv7(NOW), uuidv7(NOW)] as [string, string, string, string];
    const [mCreated, mHold, mFailed, mOther] = [uuidv7(NOW), uuidv7(NOW), uuidv7(NOW), uuidv7(NOW)] as [string, string, string, string];
    await outLeg(sender, eCreated, 'created');
    await outLeg(sender, eHold, 'pending_hold');
    await outLeg(sender, eFailed, 'failed');
    expect(await unresolvedPerDiemMoney(db, mCreated, [eCreated])).toBe(true);
    expect(await unresolvedPerDiemMoney(db, mHold, [eHold])).toBe(true);
    expect(await unresolvedPerDiemMoney(db, mFailed, [eFailed])).toBe(false);
    expect(await unresolvedPerDiemMoney(db, mOther, [eOther])).toBe(false);
    // The arm matches on the enrolment named, not on the party asking.
    expect(await unresolvedPerDiemMoney(db, mOther, [eCreated])).toBe(true);
    // Naming another member's enrolment finds nothing for this member.
    expect(await unresolvedPerDiemMoney(db, mCreated, [eOther])).toBe(false);
  });

  it('a first leg the member sent itself is not read through the recipient arm', async () => {
    const e = uuidv7(NOW);
    const party = uuidv7(NOW);
    // Sent by the member, naming its own enrolment as recipient (not a real move): the sender arm reads split_part 2, the recipient arm excludes it.
    await outLeg(party, e, 'created');
    expect(await unresolvedPerDiemMoney(db, party, [e])).toBe(false);
  });
});

describe('UNRESOLVED_TOP_UP_SQL (T-2089, TST-WAL-011)', () => {
  it('both of its arms find the member by the to_party_id index, with sequential scans off', async () => {
    const plan = await planOf(UNRESOLVED_TOP_UP_SQL, [uuidv7(NOW)]);
    expect(plan.match(/on transfer t(_\d)?\b/g)).toHaveLength(2);
    expect(plan.match(/transfer_to_party_id_created_at_idx/g)).toHaveLength(2);
    expect(plan.match(/Index Cond: \(to_party_id = /g)).toHaveLength(2);
    expect(plan).not.toContain('Seq Scan');
  });
});

// The handoff pastes the statement whole, with the binds as literals. Rebuild it from the exported constant and require the pasted line to be
// exactly it, so a change to the SQL fails here until the handoff is regenerated. The desktop checker moves the request to handoff/done/.
describe('desktop handoff T-1344 (TST-WAL-011)', () => {
  const NAME = 'T-1344-per-diem-recipient-index.md';
  const done = new URL(`../../../../handoff/done/${NAME}`, import.meta.url);
  const handoff = readFileSync(existsSync(done) ? done : new URL(`../../../../handoff/desktop/${NAME}`, import.meta.url), 'utf8');
  const fill = (sql: string, binds: string[]): string =>
    sql
      .replace(/\$(\d)/g, (_m, n: string) => binds[Number(n) - 1] ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const stepSql = (n: number): string => {
    const m = new RegExp(`^${n}\\. docker exec -i kesher-pg psql -U postgres -d club -c "explain \\(analyze, buffers\\) (.*)"$`, 'm').exec(handoff);
    return m?.[1] ?? '';
  };
  const RECIPIENT = '11111111-1111-4111-8111-111111111111';
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const PARTY = '33333333-3333-4333-8333-333333333333';

  it('step 9 is UNRESOLVED_PER_DIEM_SQL whole', () => {
    expect(stepSql(9)).toBe(fill(UNRESOLVED_PER_DIEM_SQL, [`array['${RECIPIENT}', '${OTHER}']`, "':out'", "':in'", "':undo'", `'${PARTY}'`]));
  });

  it('names the new index and the steps the card lists', () => {
    expect(handoff).toContain('ops.transfer_per_diem_recipient_idx');
    expect(handoff).toMatch(/^Task: T-1344 /);
    expect(handoff).toContain('docker rm -f kesher-pg');
  });
});
