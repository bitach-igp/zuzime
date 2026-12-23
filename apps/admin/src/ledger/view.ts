// A04 Ledger explorer (T-1809, REQ-LED-001): what the two ledger pages decide, apart from rendering. Amounts are bigint minor units
// throughout. The person chooses what an id is of; it is never guessed. The API's finance role check is the gate.
import { add, isUuidShape, type Currency, type Money } from '@zuz/domain';
import type { LedgerFilter, LedgerJournal, LedgerPosting } from '../data/types.ts';
import { money$ } from '../institutions/view.ts';

export const KIND_WORDS = { journal: 'Journal', transfer: 'Transfer', party: 'Party', account: 'Account' } as const;
export type SearchKind = keyof typeof KIND_WORDS;
export type ListKind = Exclude<SearchKind, 'journal'>;
const FILTER: Record<ListKind, LedgerFilter['by']> = { transfer: 'transferId', party: 'partyId', account: 'accountId' };

const PROBLEM_WORDS = {
  kind: 'Choose what the id is of: a journal, a transfer, a party or an account.',
  id: 'Enter one whole id, like 01932e5a-0000-7000-8000-000000000001.',
} as const;
export type SearchProblem = keyof typeof PROBLEM_WORDS;
export const problemWords = (p: SearchProblem): string => PROBLEM_WORDS[p];

export type Search = { state: 'none' } | { state: 'problem'; problems: SearchProblem[] } | { state: 'journal'; id: string } | { state: 'list'; kind: ListKind; filter: LedgerFilter };

/** The search on the address. With neither field there is nothing to look for yet. */
export function searchFrom(q: { kind?: string | undefined; id?: string | undefined }): Search {
  if (q.kind === undefined && q.id === undefined) return { state: 'none' };
  const kind = q.kind !== undefined && Object.hasOwn(KIND_WORDS, q.kind) ? (q.kind as SearchKind) : undefined;
  const id = (q.id ?? '').trim();
  const idOk = isUuidShape(id);
  if (!kind || !idOk) return { state: 'problem', problems: [...(kind ? [] : (['kind'] as const)), ...(idOk ? [] : (['id'] as const))] };
  return kind === 'journal' ? { state: 'journal', id } : { state: 'list', kind, filter: { by: FILTER[kind], id } };
}

export const journalHref = (id: string): string => `/ledger/${encodeURIComponent(id)}`;
export const listHref = (kind: ListKind, id: string): string => `/ledger?kind=${kind}&id=${encodeURIComponent(id)}`;
export const moreHref = (kind: ListKind, id: string, cursor: string): string => `${listHref(kind, id)}&cursor=${encodeURIComponent(cursor)}`;

export const at = (iso: string): string => `${iso.slice(0, 19).replace('T', ' ')} UTC`;

/** As the ledger signs it: a debit is plus, a credit is minus. */
export const signed = (m: Money): string => `${m.minor > 0n ? '+' : ''}${money$(m)}`;

/** One sum per currency, in the order the currencies first appear. */
export function sumsOf(j: LedgerJournal): Money[] {
  const sums = new Map<Currency, Money>();
  for (const { amount } of j.postings) {
    const sum = sums.get(amount.currency);
    sums.set(amount.currency, sum ? add(sum, amount) : amount);
  }
  return [...sums.values()];
}
/** The sums that are not zero. Every journal balances in each currency, so one of these is a fault to report. */
export const unbalanced = (j: LedgerJournal): Money[] => sumsOf(j).filter((m) => m.minor !== 0n);

/** The owner id the API gives the club's own accounts (`SYSTEM_OWNER` in apps/api/src/ledger/accounts.ts): no page shows it. */
export const CLUB_OWNER = '00000000-0000-7000-8000-000000000000';
export type Owner = { kind: 'none' } | { kind: 'club' } | { kind: 'member' | 'institution' | 'either'; id: string };
/** Whose account it is, as far as the API says: a pending account may be a member's or an institution's. */
export function ownerOf(p: LedgerPosting): Owner {
  const id = p.ownerPartyId;
  if (id === undefined) return { kind: 'none' };
  if (id === CLUB_OWNER) return { kind: 'club' };
  if (p.accountType === 'wallet') return { kind: 'member', id };
  return { kind: p.accountType === 'institution_master' || p.accountType === 'payout_reserve' ? 'institution' : 'either', id };
}

/** A read that failed, in words. */
export function ledgerErrorWords(code: string): string {
  switch (code) {
    case 'FORBIDDEN':
      return 'Only Zuz finance may read the ledger.';
    case 'INVALID':
      return 'That page of the list is no longer there. Search again.';
    default:
      return 'The ledger could not be read. Try again shortly.';
  }
}
