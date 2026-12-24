// GET /per-diem/{id}/report?month=YYYY-MM (T-1227, REQ-WAL-008, REQ-WAL-009): one month of a per-diem account as the bank reports it, for the
// enrolment's member and for its funder, over PerDiemReportService (T-1226), behind `wallet.perDiem`. Read only: no Idempotency-Key, no step-up.
// The flag is checked first, so FEATURE_OFF answers before a bad month. The service decides who sees what (a funder gets no `memo`) and answers
// NOT_FOUND alike for a stranger, an unknown id and an enrolment with no account. Money goes out as `{ minor: string, currency }`.
import { DomainError, toWire } from '@zuz/domain';
import type { FeatureFlags } from '../billing/capabilities.ts';
import { ok, requirePrincipal, route, type Handler } from '../http.ts';
import { PER_DIEM_FLAG } from './member-accounts.ts';
import type { PerDiemReportService } from './per-diem-report.ts';

export function perDiemReportHandlers(flags: FeatureFlags, service: PerDiemReportService): Record<string, Handler> {
  return {
    // T-1359 (REQ-WAL-014, REQ-WAL-009): the enrolments the caller is the recorded funder of. Flag first, then the service.
    listFundedPerDiems: route(async (req) => {
      const p = requirePrincipal(req);
      if (!(await flags.isOn(PER_DIEM_FLAG))) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled');
      return ok(await service.funded(p.partyId, req.query['cursor']));
    }),
    getPerDiemReport: route(async (req) => {
      const p = requirePrincipal(req);
      if (!(await flags.isOn(PER_DIEM_FLAG))) throw new DomainError('FEATURE_OFF', 'Per-diem accounts are not enabled');
      const r = await service.monthly(p.partyId, req.params['id'] ?? '', req.query['month'] ?? '');
      return ok({
        month: r.month,
        account: { status: r.account.status, balance: toWire(r.account.balance), available: toWire(r.account.available) },
        totals: { in: toWire(r.totals.in), out: toWire(r.totals.out), count: r.totals.count },
        rows: r.rows.map((x) => ({ kind: x.kind, amount: toWire(x.amount), postedAt: x.postedAt, ...(x.memo !== undefined ? { memo: x.memo } : {}), ...(x.leg !== undefined ? { leg: x.leg } : {}), ...(x.counterparty !== undefined ? { counterparty: x.counterparty } : {}), ...(x.untrusted !== undefined ? { untrusted: x.untrusted } : {}), ...(x.sendId !== undefined ? { sendId: x.sendId } : {}) })),
        ...(r.truncated ? { truncated: true } : {}),
      });
    }),
  };
}
