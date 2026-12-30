// T-2319 (REQ-WAL-002, REQ-CRD-004): the per-diem card sweep on real Postgres as `club_app`, on two pools: two sweeps at once, and a sweep beside an open,
// leave one ref; the bank is asked with no transaction open; the write waits for a closure and then stores nothing.
// PGlite runs one transaction at a time, so `per-diem-card-link.test.ts` cannot show any of these. The provider name is this run's own, so rows of other files are never swept.
// Runs only when TEST_PG_URL (owner: seeds, `pg_stat_activity`) and TEST_PG_URL_APP (`club_app`) name a migrated Postgres 16; CI's `postgres` job runs it.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { MemberAccountSimulator, type OpenMemberAccountInput } from '@zuz/ports';
import { StaticFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { createPgDatabase, type PgDatabase } from '../pg.ts';
import { freshSimulatorIds } from '../test-sim-ids.ts';
import { roundNames, tagTransaction, waitForLockWait } from '../test-pg-wait.ts';
import { MemberAccountService, PERDIEM_ACCOUNT_REF, PERDIEM_CARD_REF, PERDIEM_OWNER_REF } from './member-accounts.ts';
import { linkPerDiemCards, PER_DIEM_CARD_LOOK_GAPS_MS } from './per-diem-card-link.ts';

const url = process.env['TEST_PG_URL'];
const appUrl = process.env['TEST_PG_URL_APP'];
const run = url && appUrl ? describe : describe.skip;

const NOW = new Date('2026-12-30T09:00:00Z');
const LATER = new Date(NOW.getTime() + PER_DIEM_CARD_LOOK_GAPS_MS[1]!);
const TAG = randomBytes(4).toString('hex');
const PROVIDER = `t2319-${TAG}`;
const HOME = `h:t2319-${TAG}`;
const flags = new StaticFlags(undefined, { 'wallet.perDiem': true });

const deferred = () => {
  let release!: () => void;
  const p = new Promise<void>((r) => (release = r));
  return { p, release };
};
/** `hold()` says it was entered and waits for `release()`. */
const barrier = () => {
  const [entered, gate] = [deferred(), deferred()];
  return { entered: entered.p, release: gate.release, hold: (): Promise<void> => (entered.release(), gate.p) };
};

class Bank extends MemberAccountSimulator {
  asked = 0;
  onCardOf: (() => Promise<void>) | undefined;
  onOpen: (() => Promise<void>) | undefined;
  override async cardOf(accountRef: string, ownerRef: string) {
    this.asked += 1;
    await this.onCardOf?.();
    return super.cardOf(accountRef, ownerRef);
  }
  override async openAccount(input: OpenMemberAccountInput, key: string) {
    await this.onOpen?.();
    return super.openAccount(input, key);
  }
}

run('T-2319 the per-diem card sweep on real Postgres', () => {
  let admin: PgDatabase;
  let one: PgDatabase;
  let two: PgDatabase;
  let institution: string;
  let people = 0;
  const bank = new Bank();
  beforeAll(async () => {
    admin = createPgDatabase(url!);
    one = createPgDatabase(appUrl!);
    two = createPgDatabase(appUrl!);
    freshSimulatorIds([bank]);
    institution = uuidv7();
    await admin.query(`insert into org.institution (id, name, market) values ($1, 'Example School', 'US')`, [institution]);
  });
  afterAll(async () => void (await Promise.all([admin, one, two].map((d) => d?.close()))));
  beforeEach(() => {
    bank.asked = 0;
    bank.onCardOf = bank.onOpen = undefined;
  });

  const sweep = (db: Database, now = NOW) => linkPerDiemCards({ db, flags, markets: ['US'], bindingFor: () => ({ port: bank, provider: PROVIDER }) }, now);
  const cards = async (enrolment: string) => (await admin.query<{ external_id: string }>(`select external_id from ops.external_ref where entity_type = $1 and entity_id = $2`, [PERDIEM_CARD_REF, enrolment])).rows.map((r) => r.external_id);
  async function member() {
    const [enrolment, party] = [uuidv7(), uuidv7()];
    people += 1;
    await admin.query(`insert into identity.user_account (party_id, phone_index, phone_sealed, status, created_at) values ($1, $2, 'x', 'active', $3)`, [party, Buffer.from(`${TAG}-${people}`), NOW]);
    await admin.query(`insert into org.member (id, institution_id, member_name, member_party_id, status) values ($1, $2, 'Noa Example', $3, 'active')`, [enrolment, institution, party]);
    return { enrolment, party, owner: { firstName: 'Noa', lastName: 'Example', email: `t2319-${people}@example.test`, mobile: `+1415555${String(1000 + people)}` } };
  }
  /** An account open and stored, whose card is listed but not stored. */
  async function opened() {
    const m = await member();
    const r = await bank.openAccount({ subjectId: m.enrolment, homeRef: HOME, owner: m.owner }, `open-${m.enrolment}`);
    if (!('accountRef' in r)) throw new Error('expected an account');
    await linkRef(admin, { entityType: PERDIEM_OWNER_REF, entityId: m.enrolment, provider: PROVIDER, externalId: r.ownerRef });
    await linkRef(admin, { entityType: PERDIEM_ACCOUNT_REF, entityId: m.enrolment, provider: PROVIDER, externalId: r.accountRef });
    return { ...m, cardRef: r.cardRef! };
  }
  const opener = (db: Database, m: { owner: OpenMemberAccountInput['owner'] }) => new MemberAccountService({ db, flags, port: bank, provider: PROVIDER, homeOf: async () => HOME, owners: { read: async () => ({ owner: m.owner }) }, eligible: async () => true });
  /** Tags every transaction, so a wait on its lock can be seen. */
  const named = (base: Database, name: string): Database => ({
    query: (t, p) => base.query(t, p),
    transaction: <T,>(fn: (tx: SqlClient) => Promise<T>): Promise<T> =>
      base.transaction(async (tx) => {
        await tx.query(`set local lock_timeout = '15s'`);
        await tagTransaction(tx, name);
        return fn(tx);
      }),
  });

  it('two sweeps at once: the bank is asked once for a look, and one ref is left', async () => {
    for (let i = 0; i < 10; i += 1) {
      const m = await opened();
      bank.asked = 0;
      const both = await Promise.all([sweep(one), sweep(two)]);
      expect(both.map((r) => r.linked).sort(), `round ${i}`).toEqual([0, 1]);
      expect(both.map((r) => r.errors)).toEqual([0, 0]);
      expect([bank.asked, await cards(m.enrolment)]).toEqual([1, [m.cardRef]]);
    }
  });

  it('two sweeps with an answer each, the second due while the first still waits for the bank: the first ref written stays', async () => {
    const m = await opened();
    const b = barrier();
    bank.onCardOf = () => (bank.asked === 1 ? b.hold() : Promise.resolve());
    const slow = sweep(one);
    try {
      await b.entered;
      expect(await sweep(two, LATER)).toMatchObject({ looked: 1, linked: 1 });
    } finally {
      b.release();
    }
    expect(await slow).toMatchObject({ looked: 1, linked: 0, notStored: 1, errors: 0 });
    expect(await cards(m.enrolment)).toEqual([m.cardRef]);
  });

  it('holds no lock while the bank is asked: the enrolment and the member can be locked at once', async () => {
    const m = await opened();
    const b = barrier();
    bank.onCardOf = b.hold;
    const going = sweep(one);
    try {
      await b.entered;
      await two.transaction(async (tx) => {
        await tx.query('select 1 from org.member where id = $1 for update nowait', [m.enrolment]);
        await tx.query('select 1 from identity.user_account where party_id = $1 for update nowait', [m.party]);
      });
    } finally {
      b.release();
    }
    expect(await going).toMatchObject({ linked: 1 });
  });

  it('a sweep beside an open: it takes nothing while the open is under way, and the ref the open stored is the one left', async () => {
    const m = await member();
    const b = barrier();
    bank.onOpen = b.hold;
    const opening = opener(one, m).open({ enrolmentId: m.enrolment }, NOW);
    try {
      await Promise.race([b.entered, opening]);
      expect(await sweep(two)).toMatchObject({ looked: 0, errors: 0 });
    } finally {
      b.release();
    }
    expect(await opening).toMatchObject({ status: 'open', created: true });
    const stored = await cards(m.enrolment);
    expect(stored).toHaveLength(1);
    expect(await sweep(two, LATER)).toMatchObject({ looked: 0 });
    expect([bank.asked, await cards(m.enrolment)]).toEqual([0, stored]);
  });

  it('a sweep beside a repeated open of an account with no card stored: the open answers from its refs, and one ref is left', async () => {
    const m = await opened();
    const b = barrier();
    bank.onCardOf = b.hold;
    const going = sweep(one);
    try {
      await b.entered;
      expect(await opener(two, m).open({ enrolmentId: m.enrolment }, NOW)).toMatchObject({ status: 'open', created: false });
    } finally {
      b.release();
    }
    expect(await going).toMatchObject({ linked: 1 });
    expect(await cards(m.enrolment)).toEqual([m.cardRef]);
  });

  it('a ref another transaction has written and not committed: the sweep waits for it and leaves it', async () => {
    const m = await opened();
    const names = roundNames('t2319', 'writer', 'sweep');
    const b = barrier();
    const other = `k:t2319-${TAG}:other`;
    const writing = named(one, names.writer).transaction(async (tx) => {
      await linkRef(tx, { entityType: PERDIEM_CARD_REF, entityId: m.enrolment, provider: PROVIDER, externalId: other });
      await b.hold();
    });
    await b.entered;
    const going = sweep(named(two, names.sweep));
    try {
      await waitForLockWait(admin, { like: 'insert into ops.external_ref%', waiter: names.sweep, holder: names.writer });
    } finally {
      b.release();
    }
    await writing;
    expect(await going).toMatchObject({ looked: 1, linked: 0, notStored: 1, errors: 0 });
    expect(await cards(m.enrolment)).toEqual([other]);
  });

  it('a closure under way: the write waits for it and then stores nothing', async () => {
    const m = await opened();
    const names = roundNames('t2319', 'closure', 'sweep');
    const b = barrier();
    const closing = named(one, names.closure).transaction(async (tx) => {
      await tx.query('select status from identity.user_account where party_id = $1 for update', [m.party]);
      await tx.query(`update identity.user_account set status = 'closed' where party_id = $1`, [m.party]);
      await b.hold();
    });
    await b.entered;
    const going = sweep(named(two, names.sweep));
    try {
      await waitForLockWait(admin, { like: '%identity.user_account%for share%', waiter: names.sweep, holder: names.closure });
    } finally {
      b.release();
    }
    await closing;
    expect(await going).toMatchObject({ looked: 1, linked: 0, notStored: 1, errors: 0 });
    expect(await cards(m.enrolment)).toEqual([]);
  });
});
