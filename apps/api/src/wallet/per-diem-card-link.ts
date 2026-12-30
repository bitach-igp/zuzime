// The card of an open per-diem, looked for again after the open (T-2319, REQ-WAL-002, REQ-CRD-004). The open stores the card the bank lists with the
// account (T-2279); a card listed only later is found here, by `MemberAccountPort.cardOf`, and stored under the same ref (`perdiem_card`), where
// the member's card reads look. It reads at the bank and makes nothing there. The worker's `per-diem-card-link` job runs it.
//
// Taken: an enrolment of an institution of `markets`, `verified` or `active`, whose member is not closed, with an owner and an account ref and no
// card ref under the provider in use in that institution's market. Whether the account is open is the bank's to say, so `cardOf` reads it.
//
// Bounded: `limit` enrolments a run, and one look for each entry of `PER_DIEM_CARD_LOOK_GAPS_MS`, each at least its wait after the look before it. A look is a marker
// (`perdiem_card_look:{provider}`, `seq` the look's number) written BEFORE the bank is asked: of two sweeps only the one that wrote it asks, and a
// look that failed or was cut off is used up like any other.
//
// No transaction is open while the bank is asked. The ref is written after, once the enrolment and the member are read again (`noneClosed` orders the
// write against a closure), with `linkRef`: a ref that is there is never replaced. Counts and error classes only: no id, ref or message.
import { isMemberAccountPort, MemberAccountError, type Market } from '@zuz/ports';
import type { FeatureFlags } from '../billing/capabilities.ts';
import type { Database } from '../db.ts';
import { linkRef } from '../ops/external-ref.ts';
import { PER_DIEM_FLAG, PERDIEM_ACCOUNT_REF, PERDIEM_CARD_REF, PERDIEM_OWNER_REF } from './member-accounts.ts';
import { noneClosed } from './member-closed.ts';

export const PER_DIEM_CARD_LOOK = 'perdiem_card_look';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The wait before each look, measured from the look before it: six looks over a little more than four days. */
export const PER_DIEM_CARD_LOOK_GAPS_MS: readonly number[] = [0, 15 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR, 72 * HOUR];
/** Enrolments a run: each may read a chapter's whole card list. */
export const PER_DIEM_CARD_LINK_LIMIT = 20;

export interface PerDiemCardLinkDeps {
  db: Database;
  flags: Pick<FeatureFlags, 'isOn'>;
  /** The markets whose institutions' enrolments are read. */
  markets: readonly Market[];
  /** Asked only with the flag on: the `member-account` binding in use in a market and its `ops.external_ref` provider name. */
  bindingFor: (market: Market) => { port: unknown; provider: string } | undefined;
}

export interface PerDiemCardLinkResult {
  looked: number;
  linked: number;
  /** The bank lists no one digital card yet, or the account is not open. */
  notListed: number;
  /** Answered but not stored: a ref was there by then, or the enrolment or its member had ended. */
  notStored: number;
  unavailable: number;
  errors: number;
  errorClasses: string[];
}

interface Row {
  id: string;
  party_id: string;
  market: Market;
  account_ref: string;
  owner_ref: string;
  looks: number;
}

export async function linkPerDiemCards(d: PerDiemCardLinkDeps, now: Date, limit = PER_DIEM_CARD_LINK_LIMIT): Promise<PerDiemCardLinkResult> {
  const out: PerDiemCardLinkResult = { looked: 0, linked: 0, notListed: 0, notStored: 0, unavailable: 0, errors: 0, errorClasses: [] };
  if (!(await d.flags.isOn(PER_DIEM_FLAG))) return out;
  const bound = new Map<Market, { cardOf: (accountRef: string, ownerRef: string) => Promise<string | undefined>; provider: string }>();
  for (const market of d.markets) {
    const b = d.bindingFor(market);
    if (!b || !isMemberAccountPort(b.port) || !b.port.cardOf) continue;
    bound.set(market, { cardOf: b.port.cardOf.bind(b.port), provider: b.provider });
  }
  if (bound.size === 0) return out;

  // Past the last look the list of waits has no entry, so the comparison is null and the row is never due.
  const due = await d.db.query<Row>(
    `select m.id, m.member_party_id as party_id, b.market, a.external_id as account_ref, o.external_id as owner_ref, l.looks
       from org.member m
       join org.institution i on i.id = m.institution_id
       join unnest($1::text[], $2::text[]) b(market, provider) on b.market = i.market
       join ops.external_ref a on a.entity_type = $3 and a.entity_id = m.id and a.provider = b.provider
       join ops.external_ref o on o.entity_type = $4 and o.entity_id = m.id and o.provider = b.provider
      cross join lateral (select coalesce(max(k.seq), 0) as looks, max(k.created_at) as at from ops.workflow_marker k where k.kind = $6 || ':' || b.provider and k.subject_id = m.id) l
      where m.status in ('verified', 'active') and m.member_party_id is not null
        and not exists (select 1 from identity.user_account u where u.party_id = m.member_party_id and u.status::text = 'closed')
        and not exists (select 1 from ops.external_ref c where c.entity_type = $5 and c.entity_id = m.id and c.provider = b.provider)
        and (l.at is null or l.at <= $8::timestamptz - ($7::bigint[])[l.looks + 1] * interval '1 millisecond')
      order by l.at nulls first, m.id limit $9`,
    [[...bound.keys()], [...bound.values()].map((b) => b.provider), PERDIEM_ACCOUNT_REF, PERDIEM_OWNER_REF, PERDIEM_CARD_REF, PER_DIEM_CARD_LOOK, [...PER_DIEM_CARD_LOOK_GAPS_MS], now, limit],
  );
  const classes = new Set<string>();
  for (const row of due.rows) {
    const { cardOf, provider } = bound.get(row.market)!;
    try {
      // The look's time is the run's, not the database's, so the waits follow the clock they are compared with.
      const look = await d.db.query('insert into ops.workflow_marker (kind, subject_id, seq, value, created_at) values ($1, $2, $3, $4, $5) on conflict do nothing', [`${PER_DIEM_CARD_LOOK}:${provider}`, row.id, row.looks + 1, 'look', now]);
      if (look.rowCount === 0) continue;
      out.looked += 1;
      const cardRef = await cardOf(row.account_ref, row.owner_ref);
      if (cardRef === undefined) out.notListed += 1;
      else if (await store(d.db, row, provider, cardRef)) out.linked += 1;
      else out.notStored += 1;
    } catch (e) {
      if (e instanceof MemberAccountError && e.code === 'PROVIDER_UNAVAILABLE') out.unavailable += 1;
      else {
        out.errors += 1;
        classes.add(e instanceof MemberAccountError ? e.code : e instanceof Error ? e.constructor.name : 'unknown');
      }
    }
  }
  out.errorClasses = [...classes].sort();
  return out;
}

/** True when the ref was written now. */
async function store(db: Database, row: Row, provider: string, cardRef: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const live = await tx.query(`select 1 from org.member where id = $1 and member_party_id = $2 and status in ('verified', 'active')`, [row.id, row.party_id]);
    if (live.rowCount === 0 || !(await noneClosed(tx, [row.party_id]))) return false;
    return linkRef(tx, { entityType: PERDIEM_CARD_REF, entityId: row.id, provider, externalId: cardRef });
  });
}
