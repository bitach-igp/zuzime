// T-1412 (TST-WAL-015; REQ-WAL-015, REQ-AUTH-001): the free invite's per-minute slot is taken under the sender's advisory lock, after the in-lock replay
// re-check, on the send's own transaction (`checkKey(..., via)`). On PGlite, with the limiter over `PostgresIdentityRepository` so the hit really joins the
// transaction. S1: a replay that only the in-lock re-check can see spends no slot. S2: a send refused under the lock keeps none. S3: the limiter's own 429
// adds nothing. The real-Postgres, two-connection probes are in `funding-link-invite-slot.pg.test.ts`.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Secret, uuidv7 } from '@zuz/domain';
import { SimulatorHost } from '@zuz/simulators';
import { createApp, type App } from '../app.ts';
import { PostgresIdentityRepository } from '../auth/pg-repository.ts';
import { generateSigningKey } from '../auth/tokens.ts';
import { createPiiCipher } from '../crypto/pii.ts';
import type { Database } from '../db.ts';
import { dispatch } from '../server.ts';
import { createTestDatabase, type TestDatabase } from '../test-db.ts';
import { StaticFlags } from './capabilities.ts';
import type { FundingLinkInvite } from './funding-link-invites.ts';
import { signedUp } from '../test-accounts.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
const MIN = 60_000;
/** The pre-lock lookup of `FundingLinkInvites.create`, run on the Database itself, outside any transaction. */
const PRE_LOCK = 'select * from billing.funding_link_invite where sent_by = $1 and idempotency_key = $2';

let db: TestDatabase;
let app: App;
let blinded: App; // the same database and signing key, whose pre-lock lookup never finds the row (a send that raced the first)
let preLockLookups = 0;
let sim: SimulatorHost;
const people: Record<string, string> = {};
const tokens = new Map<App, Record<string, string>>();

const phone = (n: number): string => `+1555556${String(1000 + n)}`;
const call = (a: App, who: string, key: string, n: number, now = NOW) =>
  dispatch(a, { method: 'POST', url: '/v1/funding-link-invites', headers: { authorization: `Bearer ${tokens.get(a)![who]!}`, 'idempotency-key': key }, rawBody: JSON.stringify({ memberName: 'Dana Example', phone: phone(n) }), now });
const code = (r: { body?: unknown }): string => (r.body as { code: string }).code;
const rows = async (who: string): Promise<number> => (await db.query<{ n: number }>(`select count(*)::int as n from billing.funding_link_invite where sent_by = $1`, [people[who]!])).rows[0]!.n;
const sms = (n: number) => sim.simulators.notify.sent.filter((m) => m.to === phone(n));

beforeAll(async () => {
  db = await createTestDatabase();
  sim = new SimulatorHost();
  const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });
  const signingKey = await generateSigningKey();
  const flags = new StaticFlags(undefined, { 'wallet.funderLink': true });
  const base = { registry: sim.registry, market: 'US' as const, signingKey, issuer: 'https://api.zuz.example', clock: () => NOW, flags, pii, fundingInviteRatePerMinute: 5 };
  app = createApp({ ...base, db, identity: new PostgresIdentityRepository(db, pii) });
  const blind: Database = {
    query: async (text, params) => {
      if (text === PRE_LOCK) {
        preLockLookups++;
        return { rows: [], rowCount: 0 };
      }
      return db.query(text, params);
    },
    transaction: (fn) => db.transaction(fn),
  };
  blinded = createApp({ ...base, db: blind, identity: new PostgresIdentityRepository(db, pii) });
  for (const who of ['rita', 'sam', 'uma']) {
    people[who] = uuidv7(NOW);
    for (const a of [app, blinded]) tokens.set(a, { ...tokens.get(a), [who]: (await a.services.tokens.issue({ partyId: await signedUp(a.services.identity, people[who]!), deviceId: 'phone', roles: ['member'] })).accessToken });
    await db.query(`insert into identity.kyc_session (session_id, party_id, tier, market, provider, status, started_at, expires_at, decided_at) values ($1, $2, 'T1', 'US', 'simulator', 'approved', $3, $3::timestamptz + interval '1 day', $3)`, [`kyc-${who}`, people[who], NOW]);
  }
}, 60_000);
afterAll(async () => db.close());

describe('the free invite minute slot is taken under the sender lock (T-1412, TST-WAL-015)', () => {
  it('S1 an in-lock replay is not counted: K1 answered again from the in-lock re-check, then K5 passes and K6 is the 429', async () => {
    const first: unknown[] = [];
    for (let n = 1; n <= 4; n++) {
      const r = await call(app, 'rita', `rita-key-000${n}`, n);
      expect(r.status).toBe(201);
      first.push(r.body);
    }
    expect(preLockLookups).toBe(0);
    const replay = await call(blinded, 'rita', 'rita-key-0001', 1);
    expect(preLockLookups).toBe(1);
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first[0]);
    expect(sms(1)).toHaveLength(1);
    expect(await rows('rita')).toBe(4);
    expect((await call(app, 'rita', 'rita-key-0005', 5)).status).toBe(201);
    const sixth = await call(app, 'rita', 'rita-key-0006', 6);
    expect([sixth.status, code(sixth)]).toEqual([429, 'RATE_LIMITED']);
    expect(await rows('rita')).toBe(5);
  });

  it('S2 a send refused under the lock keeps no slot: the open-invite 409 at four sends, then a new contact is the fifth and the next is the 429', async () => {
    for (let n = 1; n <= 4; n++) expect((await call(app, 'sam', `sam-key-000${n}`, n)).status).toBe(201);
    const open = await call(app, 'sam', 'sam-key-0005', 1);
    expect([open.status, code(open)]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
    expect((await call(app, 'sam', 'sam-key-0006', 5)).status).toBe(201);
    const next = await call(app, 'sam', 'sam-key-0007', 6);
    expect([next.status, code(next)]).toEqual([429, 'RATE_LIMITED']);
    expect(await rows('sam')).toBe(5);
  });

  it('S3 the limiter\'s own 429 adds nothing: two more sends at the cap answer 429 with no row, and the next minute one succeeds', async () => {
    for (let n = 1; n <= 5; n++) expect((await call(app, 'uma', `uma-key-000${n}`, n)).status).toBe(201);
    for (const n of [6, 7]) {
      const r = await call(app, 'uma', `uma-key-000${n}`, n);
      expect([r.status, code(r)]).toEqual([429, 'RATE_LIMITED']);
    }
    expect(await rows('uma')).toBe(5);
    const later = await call(app, 'uma', 'uma-key-0008', 8, new Date(NOW.getTime() + MIN));
    expect(later.status).toBe(201);
    expect((later.body as FundingLinkInvite).status).toBe('open');
  });
});
