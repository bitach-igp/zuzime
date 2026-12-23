// The finance reads of the ledger (T-1808, REQ-LED-001, REQ-ADM-002): one journal by id, or a page of journals by transfer, party
// or account. Plain selects with no lock. A journal's metadata may hold text a person typed, so it is never selected, and neither
// is its idempotency key. An owner's party id is personal data: only the `finance` role is answered.
import { DomainError, isUuidShape, type Currency } from '@zuz/domain';
import { requireStaff } from '../admin/staff-token.ts';
import { iso } from '../dates.ts';
import type { SqlClient } from '../db.ts';
import { ok, route, type Handler } from '../http.ts';

const PAGE = 50;
const FILTERS = ['transferId', 'partyId', 'accountId'] as const;

export interface JournalFilter {
  by: (typeof FILTERS)[number];
  id: string;
}

/** The OpenAPI `AdminLedgerJournal`: amounts are signed minor units, a decimal string on the wire. */
export interface LedgerJournalView {
  id: string;
  kind: string;
  effectiveAt: string;
  createdAt: string;
  transferId?: string;
  reversesId?: string;
  reversedById?: string;
  postings: { accountId: string; accountType: string; ownerPartyId?: string; currency: Currency; amountMinor: string }[];
}

interface JournalRow {
  id: string;
  kind: string;
  effective_at: string | Date;
  created_at: string | Date;
  transfer_id: string | null;
  reverses_id: string | null;
  reversed_by_id: string | null;
}
interface PostingRow {
  journal_id: string;
  account_id: string;
  type: string;
  owner_party_id: string | null;
  currency: Currency;
  amount_minor: string;
}

/** A page ends at a posting id, which is unique; the cursor also names its filter, so it is good for that one only. */
const encodeCursor = (f: JournalFilter, posting: string): string => Buffer.from(JSON.stringify({ [f.by]: f.id, posting })).toString('base64url');
const MAX_POSTING = 2n ** 63n - 1n;
function decodeCursor(raw: string | undefined, f: JournalFilter): string {
  if (!raw) return MAX_POSTING.toString();
  try {
    const { posting } = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { posting?: unknown };
    if (typeof posting === 'string' && /^[1-9]\d{0,18}$/.test(posting) && BigInt(posting) <= MAX_POSTING && encodeCursor(f, posting) === raw) return posting;
  } catch {
    // fall through
  }
  throw new DomainError('VALIDATION_FAILED', 'cursor is not one this API gave out for this filter');
}

export class LedgerReads {
  private readonly db: SqlClient;
  constructor(db: SqlClient) {
    this.db = db;
  }

  async get(id: string): Promise<LedgerJournalView> {
    const j = isUuidShape(id) ? (await this.journals([id.toLowerCase()]))[0] : undefined;
    if (!j) throw new DomainError('NOT_FOUND', 'Journal not found');
    return j;
  }

  /** Newest posting first. A journal's place is its newest posting among those the filter names, so it is on one page, once. */
  async list(filter: JournalFilter, cursor?: string): Promise<{ items: LedgerJournalView[]; nextCursor?: string }> {
    const before = decodeCursor(cursor, filter);
    const found = await (filter.by === 'transferId' ? this.ofTransfer(filter.id, before) : filter.by === 'accountId' ? this.ofAccount(filter.id, before) : this.ofParty(filter.id, before));
    const page = found.slice(0, PAGE);
    const items = page.length ? await this.journals(page.map((x) => x.journal_id)) : [];
    return { items, ...(found.length > PAGE ? { nextCursor: encodeCursor(filter, page.at(-1)!.posting) } : {}) };
  }

  private async ofTransfer(transferId: string, before: string): Promise<{ journal_id: string; posting: string }[]> {
    const r = await this.db.query<{ journal_id: string; posting: string }>(
      `select t.journal_id, t.posting::text as posting
         from (select j.id as journal_id, (select max(p.id) from ledger.posting p where p.journal_id = j.id) as posting from ledger.journal j where j.transfer_id = $1) t
        where t.posting < $2::bigint order by t.posting desc limit ${PAGE + 1}`,
      [transferId, before],
    );
    return r.rows;
  }

  /**
   * A journal has one posting at most on an account. The bound and the order name both columns of `posting (account_id, id)`, so the
   * read walks that index from the cursor and stops at a page; ordered by id alone, it may walk every newer posting of the ledger.
   */
  private async ofAccount(accountId: string, before: string): Promise<{ journal_id: string; posting: string }[]> {
    const r = await this.db.query<{ journal_id: string; posting: string }>(
      `select p.journal_id, p.id::text as posting from ledger.posting p
        where (p.account_id, p.id) < ($1::uuid, $2::bigint) and p.account_id >= $1::uuid
        order by p.account_id desc, p.id desc limit ${PAGE + 1}`,
      [accountId, before],
    );
    return r.rows;
  }

  /**
   * The same walk on each account of the party (one per type and currency), merged. A posting counts only when it is its journal's
   * newest on these accounts; a walk passes over the others, so journals on two of the accounts make it longer than a page.
   */
  private async ofParty(partyId: string, before: string): Promise<{ journal_id: string; posting: string }[]> {
    const accounts = await this.db.query<{ id: string }>('select id from ledger.account where owner_party_id = $1', [partyId]);
    const r = await this.db.query<{ journal_id: string; posting: string }>(
      `select t.journal_id, t.id::text as posting
         from unnest($1::uuid[]) a(id) cross join lateral (
           select p.id, p.journal_id from ledger.posting p
            where (p.account_id, p.id) < (a.id, $2::bigint) and p.account_id >= a.id
              and p.id = (select max(q.id) from ledger.posting q where q.journal_id = p.journal_id and q.account_id = any($1::uuid[]))
            order by p.account_id desc, p.id desc limit ${PAGE + 1}) t
        order by t.id desc limit ${PAGE + 1}`,
      [accounts.rows.map((x) => x.id), before],
    );
    return r.rows;
  }

  /** The journals named, in the order of `ids`, each with its postings in the order they were written. */
  private async journals(ids: string[]): Promise<LedgerJournalView[]> {
    const j = await this.db.query<JournalRow>(
      `select j.id, j.kind, j.effective_at, j.created_at, j.transfer_id, j.reverses_id, r.id as reversed_by_id
         from ledger.journal j left join ledger.journal r on r.reverses_id = j.id where j.id = any($1::uuid[])`,
      [ids],
    );
    const p = await this.db.query<PostingRow>(
      `select p.journal_id, p.account_id, a.type, a.owner_party_id, p.currency, p.amount_minor::text as amount_minor
         from ledger.posting p join ledger.account a on a.id = p.account_id where p.journal_id = any($1::uuid[]) order by p.id`,
      [ids],
    );
    const views = new Map(j.rows.map((r) => [r.id, toView(r)]));
    for (const r of p.rows) {
      views.get(r.journal_id)?.postings.push({ accountId: r.account_id, accountType: r.type, ...(r.owner_party_id ? { ownerPartyId: r.owner_party_id } : {}), currency: r.currency, amountMinor: r.amount_minor });
    }
    return ids.flatMap((id) => views.get(id) ?? []);
  }
}

const toView = (r: JournalRow): LedgerJournalView => ({
  id: r.id,
  kind: r.kind,
  effectiveAt: iso(r.effective_at),
  createdAt: iso(r.created_at),
  ...(r.transfer_id ? { transferId: r.transfer_id } : {}),
  ...(r.reverses_id ? { reversesId: r.reverses_id } : {}),
  ...(r.reversed_by_id ? { reversedById: r.reversed_by_id } : {}),
  postings: [],
});

function filterOf(query: Record<string, string>): JournalFilter {
  const given = FILTERS.filter((f) => query[f] !== undefined);
  const by = given[0];
  if (!by || given.length > 1) throw new DomainError('VALIDATION_FAILED', `Give exactly one of ${FILTERS.join(', ')}`);
  const id = query[by]!;
  if (!isUuidShape(id)) throw new DomainError('VALIDATION_FAILED', `${by} must be an id`);
  return { by, id: id.toLowerCase() };
}

export function ledgerReadHandlers(reads: LedgerReads): Record<string, Handler> {
  return {
    getAdminLedgerJournal: route(async (req) => {
      requireStaff(req, 'finance');
      return ok(await reads.get(req.params['id'] ?? ''));
    }),
    listAdminLedgerJournals: route(async (req) => {
      requireStaff(req, 'finance');
      return ok(await reads.list(filterOf(req.query), req.query['cursor']));
    }),
  };
}
