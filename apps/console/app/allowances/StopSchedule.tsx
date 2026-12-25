'use client';
// "Stop this schedule" on I07's schedule page (T-1812), asking once to confirm. The decisions live in src/allowances.ts; this renders
// them. A stopped schedule goes back to the list, which no longer holds it.
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { STOP_PROBLEM, stopSchedule, type StopDeps, type StopOutcome } from '../../src/allowances.ts';
import { t, type Locale } from '../../src/i18n.ts';
import { removeFlow, type Confirm } from '../../src/team.ts';
import * as actions from './actions.ts';

const deps: StopDeps = { stop: actions.stopSchedule };

export function StopSchedule({ scheduleId, locale }: { scheduleId: string; locale: Locale }) {
  const router = useRouter();
  const [confirm, setConfirm] = useState<Confirm>('idle');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<StopOutcome | undefined>();
  // Set at the press itself: a second press can come before `busy` has disabled the button.
  const sent = useRef(false);
  // The keyboard follows the swap: to the question when it is asked, and back to the button that asked when it goes.
  const question = useRef<HTMLParagraphElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (confirm === 'armed') {
      asked.current = true;
      question.current?.focus();
    } else if (asked.current) opener.current?.focus();
  }, [confirm]);
  const stop = async () => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    setOutcome(undefined);
    const o = await stopSchedule(deps, scheduleId);
    // Stopped: the button stays disabled while the list opens.
    if (o.kind === 'stopped') return router.push('/allowances');
    sent.current = false;
    setBusy(false);
    setConfirm('idle');
    setOutcome(o);
  };
  const act = (click: 'remove' | 'confirm' | 'cancel') => {
    const next = removeFlow(confirm, click);
    if (next === 'go') void stop();
    else setConfirm(next);
  };
  return (
    <div className="card">
      {confirm === 'armed' ? (
        <>
          <p role="status" ref={question} tabIndex={-1} data-testid="schedule-stop-ask">{t('allowances.stop.confirm', locale)}</p>
          <div className="row">
            <button className="primary" type="button" disabled={busy} onClick={() => act('confirm')} data-testid="schedule-stop-yes">{t('allowances.stop.yes', locale)}</button>
            <button type="button" disabled={busy} onClick={() => act('cancel')} data-testid="schedule-stop-no">{t('allowances.stop.no', locale)}</button>
          </div>
        </>
      ) : (
        <button type="button" ref={opener} onClick={() => act('remove')} data-testid="schedule-stop">{t('allowances.stop', locale)}</button>
      )}
      {outcome && outcome.kind !== 'stopped' ? <p role="alert" className="error" data-testid="schedule-stop-problem">{t(STOP_PROBLEM[outcome.kind], locale)}</p> : null}
    </div>
  );
}
