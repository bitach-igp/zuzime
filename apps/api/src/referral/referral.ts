// Referral codes and attribution (T-1110, phase 1 gap analysis). Attribution only: it records which member's code a new member signed
// up with and counts the outcome. It stores and pays no amount, has no tier, and follows one level (a member and the code they used),
// never a chain. Compensation and its compliance are the owner and counsel decision in T-1111.
//
// Any active member may have ONE ACTIVE code at a time (T-1137: it can be rotated, so a leaked one is retired and the member holds a
// new one). It is 8 characters from a 32-symbol alphabet without look-alikes (A to Z without I and O,
// 2 to 9), drawn from a CSPRNG, unique, stored upper case. Typed or carried codes are normalised by dropping spaces and hyphens
// and upper-casing, so "abcd-efgh" and "ABCDEFGH" are one code.
//
// At sign-up a code may ride on the passkey registration. It is recorded once on the new member in an insert-only row whose unique
// referred_party_id makes the first attribution stand. An unknown, malformed, own or second code, and a flag that is off, all end the
// same way: sign-up goes on, nothing is recorded, and the caller learns nothing about whether the code existed.
// A code is never logged and never echoed in an error; the service has no logger and writes no audit entry.
//
// Rotation (T-1137) revokes the active code and makes the next one in one transaction. Nothing is updated or deleted: a revoked code is a
// row in identity.referral_code_state (insert-only) and stays on record, the new code is a new generation of the same member, and at most
// one rotation is allowed per 24 hours (counted from the state table). A revoked code attributes nothing new and is treated exactly like
// an unknown one; the attributions it already made stand, and the member's counts cover every code they have had.
//
// An ambassador sees counts only: sign-ups, how many of them hold an approved T1 (or higher) identity check, and how many have a
// settled P2P send of their own. Never a referred person's name, phone, amount or id. Behind `growth.referral`.
import { randomBytes } from 'node:crypto';
import { DomainError, uuidv7 } from '@zuz/domain';
import { inGoodStanding } from '../auth/recovery.ts';
import type { IdentityRepository } from '../auth/repository.ts';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database, SqlClient } from '../db.ts';
import { iso } from '../dates.ts';
import { ok, requirePrincipal, route, type Handler } from '../http.ts';
import { requireStaff } from '../admin/staff-token.ts';

export const REFERRAL_FLAG = 'growth.referral';
export const REFERRAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const REFERRAL_CODE_LENGTH = 8;
const FORMAT = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
const MAX_TYPED = 32;
const ATTEMPTS = 8;
/** One rotation per member in any 24 hours. */
export const ROTATION_WINDOW_MS = 24 * 60 * 60 * 1000;

export type RandomSource = (n: number) => Uint8Array;

/** A fresh code: each character takes the low five bits of one random byte, so all 32 symbols are equally likely. */
export function newReferralCode(random: RandomSource = randomBytes): string {
  const bytes = random(REFERRAL_CODE_LENGTH);
  let out = '';
  for (let i = 0; i < REFERRAL_CODE_LENGTH; i++) out += REFERRAL_ALPHABET[(bytes[i] ?? 0) & 31];
  return out;
}

/** The stored form of what a person typed or a link carried, or undefined when it cannot be a code. Never throws. */
export function normaliseReferralCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TYPED) return undefined;
  const code = raw.replace(/[\s-]/g, '').toUpperCase();
  return FORMAT.test(code) ? code : undefined;
}

export interface ReferralCounts {
  signUps: number;
  verified: number;
  firstTransfer: number;
}

export interface MyReferral extends ReferralCounts {
  code: string | null;
}

/** One code on the staff list. The counts are the ambassador's totals across every code they have had, not this code's alone. */
export interface AdminReferral extends ReferralCounts {
  code: string;
  ambassadorPartyId: string;
  createdAt: string;
  status: 'active' | 'revoked';
  revokedAt?: string;
}

interface CountRow {
  sign_ups: number;
  verified: number;
  first_transfer: number;
}

const counts = (r: CountRow | undefined): ReferralCounts => ({ signUps: r?.sign_ups ?? 0, verified: r?.verified ?? 0, firstTransfer: r?.first_transfer ?? 0 });

/** The counts of everything credited to ambassador `a.party_id`: a referred person passes T1 once approved, and has a first transfer once any P2P send of theirs has settled. */
const COUNTS_SQL = `
  count(x.referred_party_id)::int as sign_ups,
  count(x.referred_party_id) filter (where exists (select 1 from identity.kyc_session k where k.party_id = x.referred_party_id and k.status = 'approved'))::int as verified,
  count(x.referred_party_id) filter (where exists (select 1 from ops.transfer t join ops.transfer_event e on e.transfer_id = t.id where t.kind = 'p2p' and t.from_party_id = x.referred_party_id and e.to_state = 'settled'))::int as first_transfer`;

/** A code row `c` is active while no state row revokes its generation. */
const NOT_REVOKED = `not exists (select 1 from identity.referral_code_state s where s.party_id = c.party_id and s.generation = c.generation)`;

export class ReferralService {
  private readonly db: Database;
  private readonly identity: Pick<IdentityRepository, 'findUser' | 'getRestriction'>;
  private readonly flags: FeatureFlags;
  private readonly random: RandomSource;
  constructor(deps: { db: Database; identity: Pick<IdentityRepository, 'findUser' | 'getRestriction'>; flags: FeatureFlags; random?: RandomSource }) {
    this.db = deps.db;
    this.identity = deps.identity;
    this.flags = deps.flags;
    this.random = deps.random ?? randomBytes;
  }

  async assertOn(partyId: string): Promise<void> {
    if (!(await this.flags.isOn(REFERRAL_FLAG, { partyId }))) throw new DomainError('FEATURE_OFF', 'Referral codes are not available');
  }

  /** The caller's active code (null until they create one) and what every code they have had has brought in. A read creates nothing. */
  async mine(partyId: string): Promise<MyReferral> {
    const r = await this.db.query<CountRow & { code: string | null }>(
      `select (select c.code from identity.referral_code c where c.party_id = p.party_id and ${NOT_REVOKED}) as code, ${COUNTS_SQL}
       from (select $1::uuid as party_id) p
       left join identity.referral_attribution x on x.ambassador_party_id = p.party_id
       group by p.party_id`,
      [partyId],
    );
    return { code: r.rows[0]?.code ?? null, ...counts(r.rows[0]) };
  }

  /**
   * The member's active code, made on first use. A per-member advisory lock (a bigint key from its own prefix, so it cannot meet the audit
   * chain's two-int4 key or another feature's) is taken first and held to the end of the transaction, and the read after it is a new
   * statement, so under READ COMMITTED it sees what the lock holder committed: two simultaneous first calls end with one code.
   * A stronger isolation level would keep an older snapshot, so it is refused rather than trusted. A code that collides with another
   * member's is drawn again.
   */
  async getOrCreate(partyId: string, now: Date): Promise<string> {
    await this.assertGoodStanding(partyId, now);
    return this.locked(partyId, async (tx) => {
      const latest = await this.latest(tx, partyId);
      if (latest && !latest.revoked) return latest.code;
      return this.issue(tx, partyId, latest?.generation, now);
    });
  }

  /**
   * Retires the member's active code and gives them a new one, in one transaction under the same per-member lock as above (so two
   * simultaneous rotations, or a rotation beside a first call, cannot both win). The old code is not touched: a row in the insert-only
   * state table says it is revoked, and the new code is the member's next generation. Allowed once per 24 hours, counted from the state
   * table; a member with no active code has nothing to rotate. Any failure rolls the revocation back with it.
   */
  async rotate(partyId: string, now: Date): Promise<string> {
    await this.assertGoodStanding(partyId, now);
    return this.locked(partyId, async (tx) => {
      const latest = await this.latest(tx, partyId);
      if (!latest || latest.revoked) throw new DomainError('IDEMPOTENCY_CONFLICT', 'There is no active referral code to replace');
      const last = await tx.query<{ at: string | Date | null }>('select max(revoked_at) as at from identity.referral_code_state where party_id = $1', [partyId]);
      const at = last.rows[0]?.at;
      if (at && new Date(at).getTime() > now.getTime() - ROTATION_WINDOW_MS) throw new DomainError('LIMIT_EXCEEDED', 'A referral code can be replaced once a day');
      await tx.query('insert into identity.referral_code_state (id, party_id, generation, revoked_at) values ($1, $2, $3, $4)', [uuidv7(now), partyId, latest.generation, now]);
      return this.issue(tx, partyId, latest.generation, now);
    });
  }

  private async assertGoodStanding(partyId: string, now: Date): Promise<void> {
    const user = await this.identity.findUser(partyId);
    if (!user || !(await inGoodStanding(this.identity, user, now))) throw new DomainError('FORBIDDEN', 'Referral codes are for active members');
  }

  /** Runs `fn` in a transaction holding the member's lock, READ COMMITTED only. */
  private locked<T>(partyId: string, fn: (tx: SqlClient) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const lock = await tx.query<{ level: string }>(`select current_setting('transaction_isolation') as level from (select pg_advisory_xact_lock(hashtextextended('referral-code:' || $1::text, 0))) l`, [partyId]);
      if (lock.rows[0]?.level !== 'read committed') throw new Error('referral code creation needs READ COMMITTED');
      return fn(tx);
    });
  }

  /** The member's newest code row and whether it is revoked (read after the lock, so it is current). */
  private async latest(tx: SqlClient, partyId: string): Promise<{ code: string; generation: number; revoked: boolean } | undefined> {
    const r = await tx.query<{ code: string; generation: number; revoked: boolean }>(
      `select c.code, c.generation, exists (select 1 from identity.referral_code_state s where s.party_id = c.party_id and s.generation = c.generation) as revoked
       from identity.referral_code c where c.party_id = $1 order by c.generation desc limit 1`,
      [partyId],
    );
    return r.rows[0];
  }

  /**
   * Inserts the member's next generation, drawing again only on a collision with another member's code (8 draws, then an error and no
   * row). `on conflict (code)` names that one index: a conflict on (party_id, generation) means another transaction already issued this
   * generation, so it is not redrawn but raised as 409 IDEMPOTENCY_CONFLICT (the transaction is aborted by the 23505 either way).
   */
  private async issue(tx: SqlClient, partyId: string, after: number | undefined, now: Date): Promise<string> {
    for (let i = 0; i < ATTEMPTS; i++) {
      let made: { rows: { code: string }[] };
      try {
        made = await tx.query<{ code: string }>(
          'insert into identity.referral_code (party_id, code, created_at, generation, replaces_generation) values ($1, $2, $3, $4, $5) on conflict (code) do nothing returning code',
          [partyId, newReferralCode(this.random), now, (after ?? 0) + 1, after ?? null],
        );
      } catch (e) {
        if ((e as { code?: unknown }).code === '23505') throw new DomainError('IDEMPOTENCY_CONFLICT', 'A referral code was issued for this member at the same time');
        throw e;
      }
      if (made.rows[0]) return made.rows[0].code;
    }
    throw new Error('could not allocate a referral code');
  }

  /**
   * Credits the new member to the code's owner, once. Called at sign-up and never throws: a flag that is off, a code that is not one,
   * an unknown code, a revoked code (T-1137: it reads as unknown), the member's own code, a second code and a database failure all return quietly, so sign-up is never blocked and
   * the caller cannot tell them apart. One statement does the whole write; the unique referred_party_id index settles two
   * simultaneous attributions, and the loser inserts nothing.
   */
  async attribute(referredPartyId: string, raw: unknown, now: Date): Promise<void> {
    const code = await this.attributable(referredPartyId, raw);
    if (code) await this.attributeOn(undefined, referredPartyId, code, now);
  }

  /**
   * Sign-up's first half of `attribute` (T-1238), run BEFORE its transaction: the normalised code when it is well formed and the flag is
   * on for the member, else undefined. It reads the flag on the pool, which must not happen inside the sign-up transaction (a second
   * connection while one is held: PGlite's single connection would wait forever, and a busy pool could run dry). Never throws.
   */
  async attributable(referredPartyId: string, raw: unknown): Promise<string | undefined> {
    try {
      const code = normaliseReferralCode(raw);
      return code && (await this.flags.isOn(REFERRAL_FLAG, { partyId: referredPartyId })) ? code : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The write of `attribute`, on the given transaction (T-1238: the sign-up's, so the attribution commits with the account or not at
   * all), in a savepoint of its own: a failing insert is rolled back to it and the transaction goes on. Undefined `tx`: on the pool.
   * Never throws; `code` is what `attributable` returned.
   */
  async attributeOn(tx: SqlClient | undefined, referredPartyId: string, code: string, now: Date): Promise<void> {
    const sql: SqlClient = tx ?? this.db;
    try {
      if (tx) await tx.query('savepoint referral_attribution');
      try {
        await sql.query(
          `insert into identity.referral_attribution (id, referred_party_id, ambassador_party_id, recorded_at)
           select $1::uuid, $2::uuid, c.party_id, $4::timestamptz from identity.referral_code c where c.code = $3 and c.party_id <> $2::uuid and ${NOT_REVOKED}
           on conflict do nothing`,
          [uuidv7(now), referredPartyId, code, now],
        );
      } catch {
        if (tx) await tx.query('rollback to savepoint referral_attribution');
        return;
      }
      if (tx) await tx.query('release savepoint referral_attribution');
    } catch {
      // The savepoint statements themselves failed (the connection is gone): the sign-up transaction cannot commit either.
      return;
    }
  }

  /**
   * Every code, newest first (created_at then code, both explicit), cursor-paged. The page of codes is chosen first; the counts are then
   * computed for the ambassadors on that page only, so the cost follows the page size, not the number of codes or attributions. Counts are
   * the ambassador's totals across every code they have had. Ambassadors by party id; nothing about the people they brought in.
   */
  async list(cursor: string | undefined, limit: number): Promise<{ items: AdminReferral[]; nextCursor?: string }> {
    const after = decodeCursor(cursor);
    const codes = await this.db.query<{ code: string; party_id: string; created_at: string | Date; revoked_at: string | Date | null }>(
      `select c.code, c.party_id, c.created_at, s.revoked_at
       from identity.referral_code c
       left join identity.referral_code_state s on s.party_id = c.party_id and s.generation = c.generation
       where ($1::timestamptz is null or (c.created_at, c.code) < ($1::timestamptz, $2::text))
       order by c.created_at desc, c.code desc
       limit $3`,
      [after?.at ?? null, after?.code ?? null, limit + 1],
    );
    const page = codes.rows.slice(0, limit);
    const ambassadors = [...new Set(page.map((x) => x.party_id))];
    const byAmbassador = new Map<string, ReferralCounts>();
    if (ambassadors.length > 0) {
      const tallies = await this.db.query<CountRow & { ambassador_party_id: string }>(
        `select x.ambassador_party_id, ${COUNTS_SQL}
         from identity.referral_attribution x
         where x.ambassador_party_id in (select jsonb_array_elements_text($1::jsonb)::uuid)
         group by x.ambassador_party_id`,
        [JSON.stringify(ambassadors)],
      );
      for (const t of tallies.rows) byAmbassador.set(t.ambassador_party_id, counts(t));
    }
    const last = page[page.length - 1];
    const items = page.map<AdminReferral>((x) => ({
      code: x.code,
      ambassadorPartyId: x.party_id,
      createdAt: iso(x.created_at),
      status: x.revoked_at ? 'revoked' : 'active',
      ...(x.revoked_at ? { revokedAt: iso(x.revoked_at) } : {}),
      ...(byAmbassador.get(x.party_id) ?? counts(undefined)),
    }));
    return { items, ...(codes.rows.length > limit && last ? { nextCursor: encodeCursor({ at: iso(last.created_at), code: last.code }) } : {}) };
  }
}

const encodeCursor = (c: { at: string; code: string }): string => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(raw: string | undefined): { at: string; code: string } | undefined {
  if (raw === undefined) return undefined;
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { at?: unknown; code?: unknown };
    if (typeof c.at === 'string' && !Number.isNaN(Date.parse(c.at)) && typeof c.code === 'string' && FORMAT.test(c.code)) return { at: c.at, code: c.code };
  } catch {
    // falls through to the refusal below
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave out');
}

const PAGE_DEFAULT = 25;
const PAGE_MAX = 100;
function pageSize(raw: string | undefined): number {
  if (raw === undefined) return PAGE_DEFAULT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > PAGE_MAX) throw new DomainError('VALIDATION_FAILED', `limit must be a whole number from 1 to ${PAGE_MAX}`);
  return n;
}

/** The member's three operations and the staff list. Order of checks: bearer, then the flag, then the work. */
export function referralHandlers(svc: ReferralService): Record<string, Handler> {
  return {
    getMyReferral: route(async (req) => {
      const p = requirePrincipal(req);
      await svc.assertOn(p.partyId);
      return ok(await svc.mine(p.partyId));
    }),
    createMyReferralCode: route(async (req) => {
      const p = requirePrincipal(req);
      await svc.assertOn(p.partyId);
      await svc.getOrCreate(p.partyId, req.now);
      return ok(await svc.mine(p.partyId));
    }),
    rotateMyReferralCode: route(async (req) => {
      const p = requirePrincipal(req);
      await svc.assertOn(p.partyId);
      await svc.rotate(p.partyId, req.now);
      return ok(await svc.mine(p.partyId));
    }),
    listAdminReferrals: route(async (req) => {
      const p = requireStaff(req);
      await svc.assertOn(p.partyId);
      return ok(await svc.list(req.query['cursor'], pageSize(req.query['limit'])));
    }),
  };
}
