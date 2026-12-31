'use client';
// I07's interactive half (T-0610): preview a schedule's run for a date, run it with a passkey step-up, and
// Approve as the second finance member. The decisions live in src/allowances.ts; this renders them.
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { earlierRun, executeRun, fmt, paidKey, previewRun, type PreviewView, type RunDeps, type RunNumbers, type RunSummary, type RunView } from '../../src/allowances.ts';
import { t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { passkeyStepUp } from '../step-up-flow.ts';
import { previewAllowance, runAllowance } from './actions.ts';

function useDeps(): RunDeps {
  return useMemo<RunDeps>(
    () => ({
      preview: previewAllowance,
      run: runAllowance,
      stepUp: passkeyStepUp,
      newKey: () => crypto.randomUUID(),
    }),
    [],
  );
}

const errorKey = (code: string, otherwise: CopyKey = 'error.generic'): CopyKey => (code === 'UNAUTHENTICATED' ? 'error.signedOut' : code === 'FORBIDDEN' ? 'error.forbidden' : otherwise);

/**
 * After the sign-in ended, with an outcome that is not confirmed, or with numbers that changed, the page is not loaded again: a load that goes to
 * the sign-in, or that fails too, would take the words with it.
 */
const keepsPage = (view: RunView): boolean => view.kind === 'unknown' || view.kind === 'changed' || (view.kind === 'error' && view.code === 'UNAUTHENTICATED');

/** `approving`: on a waiting run, whose numbers the approver cannot change. */
function Outcome({ view, locale, approving = false }: { view: RunView; locale: Locale; approving?: boolean }) {
  switch (view.kind) {
    case 'completed':
      return <p role="status" data-testid="run-done">{t(paidKey('allowances.run.done', view.run.rail), locale, { paid: view.run.memberCount, total: fmt(view.run.total, locale) })}</p>;
    case 'failed':
      return <p role="status" className="error" data-testid="run-failed">{t('allowances.run.failed', locale, { failures: view.run.failures ?? 0 })}</p>;
    case 'waiting':
      return <p role="status" data-testid="run-waiting">{view.run.secondApprovalAbove ? t('allowances.run.waiting', locale, { above: fmt(view.run.secondApprovalAbove, locale) }) : t('allowances.status.awaiting_second_approval', locale)}</p>;
    case 'running':
      return <p role="status" data-testid="run-running">{view.run.pending ? t('allowances.run.running.pending', locale, { pending: view.run.pending }) : t('allowances.run.running', locale)}</p>;
    case 'changed':
      return <p role="alert" className="error" data-testid="run-changed">{t(approving ? 'allowances.run.changed.waiting' : 'allowances.run.changed', locale, { count: view.now.memberCount, total: fmt(view.now.total, locale) })}</p>;
    case 'cancelled':
      return <p role="alert" className="error" data-testid="run-cancelled">{t('allowances.stepUp.cancelled', locale)}</p>;
    case 'unknown':
      return <p role="alert" className="error" data-testid="run-unknown">{t('allowances.run.unknown', locale)}</p>;
    case 'off':
      return <p role="status" data-testid="run-off">{t('allowances.off', locale)}</p>;
    case 'error':
      return <p role="alert" className="error" data-testid="run-error">{t(errorKey(view.code), locale)}</p>;
  }
}

/** `spent`: a one-time schedule that has had its run (T-2321). No date, preview or run is offered; the outcome of a run just made stays. */
export function RunPanel({ scheduleId, defaultDate, locale, canRun, runs, spent = false }: { scheduleId: string; defaultDate: string; locale: Locale; canRun: boolean; runs: readonly RunSummary[]; spent?: boolean }) {
  const deps = useDeps();
  const router = useRouter();
  const [date, setDate] = useState(defaultDate);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<PreviewView | undefined>();
  const [outcome, setOutcome] = useState<RunView | undefined>();
  // Dates whose run has no confirmed outcome: until the page is loaded again their warning stays and no Run is offered.
  const [unconfirmed, setUnconfirmed] = useState<ReadonlySet<string>>(new Set());
  const already = earlierRun(runs, scheduleId, date);

  const doPreview = async () => {
    setBusy(true);
    setOutcome(undefined);
    setPreview(await previewRun(deps, scheduleId, date));
    setBusy(false);
  };
  const doRun = async (shown: RunNumbers) => {
    setBusy(true);
    const view = await executeRun(deps, scheduleId, date, shown);
    if (view.kind === 'unknown') setUnconfirmed((dates) => new Set(dates).add(date));
    else setOutcome(view);
    // The old numbers leave the page: only a new preview offers the run again.
    if (view.kind === 'changed') setPreview(undefined);
    setBusy(false);
    if (!keepsPage(view)) router.refresh();
  };

  return (
    <div className="card">
      {spent ? <p data-testid="run-once">{t('allowances.run.once', locale)}</p> : (
        <div className="row">
          <label>
            {t('allowances.date', locale)}{' '}
            <input type="date" value={date} onChange={(e) => { setDate(e.target.value); setPreview(undefined); setOutcome(undefined); }} data-testid="run-date" />
          </label>
          <button type="button" disabled={busy} onClick={() => void doPreview()} data-testid="run-preview">{t('allowances.preview', locale)}</button>
        </div>
      )}
      {already && !spent ? <p className="muted" data-testid="run-earlier">{already.requestedByMe && already.status === 'awaiting_second_approval' ? t('allowances.run.mine', locale) : t('allowances.run.earlier', locale, { date: already.runDate })}</p> : null}
      {preview?.kind === 'preview' ? (
        <>
          <div className="stats" data-testid="preview-stats">
            <div className="stat">
              <div className="label">{t(paidKey('allowances.preview.members', preview.run.rail), locale)}</div>
              <div className="value">{preview.run.memberCount}</div>
            </div>
            <div className="stat">
              <div className="label">{t('allowances.preview.totalLabel', locale)}</div>
              <div className="value" dir="ltr">{fmt(preview.run.total, locale)}</div>
            </div>
          </div>
          {preview.run.needsSecondApproval && preview.run.secondApprovalAbove ? <p className="card" role="note" data-testid="preview-approver">{t('allowances.preview.approver', locale, { above: fmt(preview.run.secondApprovalAbove, locale) })}</p> : null}
          {preview.run.rows?.length ? (
            <table className="table" data-testid="preview-rows">
              <tbody>
                {preview.run.rows.map((r, i) => (
                  <tr key={i}>
                    <td>{r.memberName}</td>
                    <td className="num" dir="ltr">{fmt(r.amount, locale)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="muted">{t(paidKey('allowances.preview.empty', preview.run.rail), locale)}</p>}
          <p data-testid="preview-total"><strong>{t(paidKey('allowances.preview.total', preview.run.rail), locale, { count: preview.run.memberCount, total: fmt(preview.run.total, locale) })}</strong></p>
          {canRun && !already && !spent && preview.run.memberCount > 0 && !outcome && !unconfirmed.has(date) ? (
            <button className="primary" type="button" disabled={busy} onClick={() => void doRun(preview.run)} data-testid="run-go">{t('allowances.run', locale)}</button>
          ) : null}
        </>
      ) : preview?.kind === 'off' ? <Outcome view={{ kind: 'off' }} locale={locale} /> : preview ? (
        <p role="alert" className="error" data-testid="preview-error">{t(errorKey(preview.code, 'allowances.preview.failed'), locale)}</p>
      ) : null}
      {unconfirmed.has(date) ? <Outcome view={{ kind: 'unknown' }} locale={locale} /> : null}
      {outcome ? <Outcome view={outcome} locale={locale} /> : null}
    </div>
  );
}

/**
 * The second finance member's Approve on a waiting run: the same run, posted again with the numbers of its row (T-2332), with a step-up. A run that is still paying leaves the
 * list as it is: a running run has no Approve button, so a load would take the words with it.
 */
export function ApproveButton({ scheduleId, runDate, asked, locale }: { scheduleId: string; runDate: string; asked: RunNumbers; locale: Locale }) {
  const deps = useDeps();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<RunView | undefined>();
  return (
    <>
      <button className="primary" type="button" disabled={busy || !!outcome} onClick={async () => { setBusy(true); const view = await executeRun(deps, scheduleId, runDate, asked); setOutcome(view); setBusy(false); if (!keepsPage(view) && view.kind !== 'running') router.refresh(); }} data-testid={`approve-${scheduleId}-${runDate}`}>
        {t('allowances.approve', locale)}
      </button>
      {outcome ? <Outcome view={outcome} locale={locale} approving /> : null}
    </>
  );
}
