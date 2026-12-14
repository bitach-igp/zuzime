// Home projection source (T-1438, REQ-LED-003; ADR-019 decision 2 part 2 and consequence (b)): an institution's home checking account as a `home`
// projection account, read through InstitutionBankingPort.account and .transactions. The institution is a customer too, so every per-diem move
// has a home leg here. This file adds no flag of its own: ingestWindow applies the same flags as for a per-diem. A row is what the bank listed:
// the provider's description is untrusted text and is dropped here, never stored; the port carries no payment ref and no `available`.
import { DomainError } from '@zuz/domain';
import { InstitutionBankingError, type InstitutionBankingPort } from '@zuz/ports';
import type { Database } from '../db.ts';
import { ensureAccount, type ProjectionRow, type ProjectionSource } from './projection.ts';

/** The home source over an InstitutionBankingPort; `accountRef` is the institution's banking entity ref. */
export function homeSource(port: InstitutionBankingPort, provider: string): ProjectionSource {
  return {
    kind: 'home',
    provider,
    async *rows(accountRef, from, to) {
      try {
        for await (const t of port.transactions({ entityRef: accountRef, from, to })) {
          // The port's window is inclusive at both ends; the projection's is [from, to), so a row at `to` belongs to the next window.
          if (t.postedAt.getTime() >= to.getTime()) continue;
          const row: ProjectionRow = { transactionRef: t.transactionRef, kind: t.kind, amount: t.amount, postedAt: t.postedAt };
          yield row;
        }
      } catch (e) {
        throw mapBankingError(e);
      }
    },
    async figures(accountRef) {
      try {
        // No `available`: the port does not carry one, and the snapshot stores null.
        return { balance: (await port.account(accountRef)).balance };
      } catch (e) {
        throw mapBankingError(e);
      }
    },
  };
}

/** Fixed text, so no vendor message reaches a problem body or a log line. */
function mapBankingError(e: unknown): unknown {
  if (!(e instanceof InstitutionBankingError)) return e;
  if (e.code === 'PROVIDER_UNAVAILABLE') return new DomainError('PROVIDER_UNAVAILABLE', 'The bank listing could not be read');
  if (e.code === 'NOT_FOUND' || e.code === 'NOT_APPROVED') return new DomainError('NOT_FOUND', 'The bank account is not known');
  if (e.code === 'IDEMPOTENCY_CONFLICT') return new DomainError('IDEMPOTENCY_CONFLICT', 'The bank refused the request as a conflict');
  if (e.code === 'VALIDATION_FAILED') return new DomainError('VALIDATION_FAILED', 'The bank listing could not be read');
  // OUTCOME_UNKNOWN, REJECTED, NOT_CANCELLABLE and any later code are bank-side failures, never the caller's: fixed text, no vendor text.
  return new DomainError('PROVIDER_UNAVAILABLE', 'The bank listing could not be read');
}

export interface EnsureHomeAccountInput {
  institutionId: string;
  /** The institution's linked banking entity ref (ops.external_ref, from the US-banking link); none means nothing is linked. */
  entityRef: string | undefined;
  provider: string;
  market: 'IL' | 'US';
  now: Date;
}

/** The institution's `home` projection account (USD), made once. No linked entity is NOT_FOUND and writes nothing. */
export async function ensureHomeAccount(db: Database, i: EnsureHomeAccountInput): Promise<string> {
  if (i.entityRef === undefined || i.entityRef === '') throw new DomainError('NOT_FOUND', 'The institution has no linked bank account');
  return ensureAccount(db, { kind: 'home', subjectId: i.institutionId, accountRef: i.entityRef, provider: i.provider, currency: 'USD', market: i.market, now: i.now });
}
