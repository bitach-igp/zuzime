// Keeping institution KYB current (T-0624, REQ-INS-013, REQ-INS-014, ADR-017), two daily jobs:
// - the rescreen asks the KybPort about every approved institution in this market, under every name its record
//   holds (T-2115), and about the people in its record; the institution is clear only when each name is. A
//   sanctions answer that differs from the latest check is recorded: a new potential match is a hit, which
//   suspends the institution's payouts and credit draws through the gate (T-0621) until compliance disposes
//   of it; a delisting is recorded clear. The same answer as last time writes nothing, so a false positive
//   compliance has disposed of is not raised again every morning, and a second run on a day writes nothing;
// - the refresh drops an approval past its review date to approved with limits (`refresh_overdue`).
// Registry and exempt-status polling join the rescreen once a vendor is bound (out of scope here).
import type { InstitutionKyb, KybCheck } from '@zuz/api/institutions/kyb';
import { evidenceRefOf, KYB_CHECKS_FLAG, lockScreenedNames, screenRecord } from '@zuz/api/institutions/kyb-checks';
import type { FeatureFlags } from '@zuz/api/billing/capabilities';
import type { Database } from '@zuz/api/db';
import { KybError, type KybMarket, type KybPort, type ScreeningMatch } from '@zuz/ports';

export interface RescreenResult {
  institutions: number;
  newMatches: number;
  cleared: number;
  /** Institutions the provider could not answer for, or whose names kept changing; the next day's run asks again. */
  failed: number;
  skipped?: 'flag_off';
}

/** The references of a set of sanctions matches, order aside: what "the same answer" compares. */
const refs = (matches: readonly Pick<ScreeningMatch, 'reference'>[]): string => matches.map((m) => m.reference).sort().join(' ');
/** How often one institution is screened in a run while names are still being added to its record. */
const SCREEN_ATTEMPTS = 2;
/** The last screening's answer, or undefined when the subject was never screened (missing or excepted counts as never). */
const previous = (c: KybCheck | undefined): string | undefined =>
  c?.result === 'hit' ? refs((c.detail['matches'] as { reference: string }[] | undefined) ?? []) : c?.result === 'clear' ? '' : undefined;

export class KybRescreen {
  private readonly db: Database;
  private readonly kyb: InstitutionKyb;
  private readonly flags: FeatureFlags;
  private readonly port: KybPort;
  private readonly provider: string;
  private readonly market: KybMarket;
  private readonly clock: () => Date;
  constructor(db: Database, kyb: InstitutionKyb, flags: FeatureFlags, port: KybPort, provider: string, market: KybMarket, clock: () => Date) {
    this.db = db;
    this.kyb = kyb;
    this.flags = flags;
    this.port = port;
    this.provider = provider;
    this.market = market;
    this.clock = clock;
  }

  async run(): Promise<RescreenResult> {
    const out: RescreenResult = { institutions: 0, newMatches: 0, cleared: 0, failed: 0 };
    // Like the checks themselves (T-0622): a simulator's answer is never evidence until a vendor is bound.
    if (!(await this.flags.isOn(KYB_CHECKS_FLAG))) return { ...out, skipped: 'flag_off' };
    const now = this.clock();
    let failure: { error: unknown } | undefined;
    for (const id of await this.approved()) {
      out.institutions += 1;
      try {
        const written = await this.screenInstitution(id, now);
        if (!written) out.failed += 1;
        else {
          out.newMatches += written.filter(Boolean).length;
          out.cleared += written.filter((hit) => !hit).length;
        }
      } catch (error) {
        // The later institutions are screened all the same; the run then fails, so it is run again.
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
    return out;
  }

  /**
   * One institution's rescreen: its new rows are written together, under its credit lock, and only when every name the
   * record then holds was screened. Answers one flag per row written (a hit or not), or undefined when nothing could be.
   */
  private async screenInstitution(id: string, now: Date): Promise<boolean[] | undefined> {
    for (let attempt = 0; attempt < SCREEN_ATTEMPTS; attempt++) {
      const [record, names] = await Promise.all([this.kyb.peopleAndChecks(id), this.kyb.institutionNames(id)]);
      let screened;
      try {
        screened = await screenRecord(this.port, names, record.people);
      } catch (e) {
        if (!(e instanceof KybError)) throw e;
        return undefined;
      }
      const subjects = [undefined, ...record.people.map((p) => p.id)];
      const written = await this.db.transaction(async (tx) => {
        if (!(await lockScreenedNames(this.kyb, tx, id, names))) return undefined;
        const results: boolean[] = [];
        for (const [i, answer] of screened.entries()) {
          const personId = subjects[i];
          const matches = answer.matches.filter((m) => m.kind === 'sanctions');
          const last = previous(record.checks.find((c) => c.kind === 'sanctions' && c.personId === personId));
          if (last !== undefined && refs(matches) === last) continue;
          await this.kyb.recordCheck(
            id,
            {
              kind: 'sanctions',
              ...(personId ? { personId } : {}),
              result: matches.length ? 'hit' : 'clear',
              provider: this.provider,
              evidenceRef: evidenceRefOf(matches.map((m) => m.reference).sort()) || 'screened:sanctions',
              detail: { rescreen: true, ...(matches.length ? { matches: matches.map(({ list, score, reference }) => ({ list, score, reference })) } : {}) },
            },
            undefined,
            now,
            tx,
          );
          results.push(matches.length > 0);
        }
        return results;
      });
      if (written) return written;
    }
    return undefined;
  }

  /** Approved institutions in this market. */
  private async approved(): Promise<string[]> {
    const r = await this.db.query<{ id: string }>(
      `select i.id
         from org.institution i
         join lateral (select d.status from org.kyb_decision d where d.institution_id = i.id order by d.seq desc limit 1) d on true
        where i.market = $1 and d.status in ('approved', 'approved_with_limits')
        order by i.id`,
      [this.market],
    );
    return r.rows.map((x) => x.id);
  }
}

export class KybRefresh {
  private readonly kyb: Pick<InstitutionKyb, 'refreshOverdue'>;
  private readonly clock: () => Date;
  constructor(kyb: Pick<InstitutionKyb, 'refreshOverdue'>, clock: () => Date) {
    this.kyb = kyb;
    this.clock = clock;
  }

  async run(now: Date = this.clock()): Promise<{ lapsed: number }> {
    return { lapsed: (await this.kyb.refreshOverdue(now)).length };
  }
}
