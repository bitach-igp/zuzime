// One flag: the switch-on checklist (release gates; information only outside production, T-2273), the two-person flip, and the kill switch.
// Where the checklist holds, each gate is signed off here with a note that says where the evidence is (T-2296). Notes are staff text, shown as text.
import { randomUUID } from 'node:crypto';
import { gateSigned, type GateOutcome } from '@zuz/domain';
import { notFound } from 'next/navigation';
import { getConfig } from '../../../src/config.ts';
import { getAdminData } from '../../../src/data/index.ts';
import type { FlagState } from '../../../src/data/types.ts';
import { flagErrorWords, gateWords, missingGateWords } from '../../../src/providers/flag-errors.ts';
import { lastChangedWords } from '../../../src/providers/bindings.ts';
import { isMoneyFlag } from '../../../src/providers/money-flags.ts';
import { APPROVALS_REQUIRED, CHECKLIST_INFO_COPY, checklistEnforced, evaluateFlip, gatesFor, type ReleaseGate } from '../../../src/providers/release-gates.ts';
import { jerusalem } from '../../../src/team/audit-view.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { ownApprovalHere, OWN_APPROVAL_WORDS } from '../../../src/ui/own-approval.ts';

const OUTCOME_WORDS: Record<GateOutcome, string> = { met: 'Done', not_applicable: 'Does not apply', withdrawn: 'Withdrawn' };

/** One gate: its words, its latest sign-off, and the form that signs it off or, once signed, withdraws that. */
function Gate({ gate, flag, action }: { gate: ReleaseGate; flag: FlagState; action: string }) {
  const last = flag.signoffs.find((s) => s.gate === gate.id);
  const signed = flag.gatesTicked.includes(gate.id);
  const words = gateWords(gate.id);
  return (
    <section aria-label={gate.label} style={{ marginBottom: 16 }}>
      <strong>{gate.label}</strong>
      {words ? <div>{words.means}</div> : null}
      {last ? (
        <div>
          <span className={`tag ${signed ? 'green' : 'amber'}`}>{OUTCOME_WORDS[last.outcome]}</span> <bdi>{last.note}</bdi>
          <br />
          <span className="muted">
            <bdi>{last.by}</bdi> · {jerusalem(last.at)} (Israel)
          </span>
        </div>
      ) : null}
      {signed ? null : <div className="muted">Write in the note: {words?.record ?? gate.evidence}</div>}
      <form method="post" action={action}>
        <input type="hidden" name="gate" value={gate.id} />
        <input type="hidden" name="key" value={randomUUID()} />
        {signed ? (
          <input type="hidden" name="outcome" value="withdrawn" />
        ) : (
          <label>
            Outcome{' '}
            <select name="outcome" required>
              <option value="met">{OUTCOME_WORDS.met}</option>
              {gateSigned(gate.id, 'not_applicable') ? <option value="not_applicable">{OUTCOME_WORDS.not_applicable}</option> : null}
            </select>
          </label>
        )}{' '}
        <label>
          {signed ? 'Why it is withdrawn' : 'Note'} <input name="note" dir="auto" maxLength={500} required autoComplete="off" />
        </label>{' '}
        <button type="submit">{signed ? 'Withdraw' : 'Save'}</button>
      </form>
    </section>
  );
}

export default async function FlagPage({ params, searchParams }: { params: Promise<{ key: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { key } = await params;
  const sp = await searchParams;
  const flag = await (await getAdminData()).getFlag(key);
  if (!flag) notFound();
  const actor = await currentActor();
  const gates = gatesFor(key);
  const pending = flag.pendingFlip;
  const mine = pending !== undefined && pending.approvals.includes(actor.subject);
  const ownApproval = ownApprovalHere();
  const enforced = checklistEnforced(getConfig().ADMIN_ENVIRONMENT);
  const evaluation = evaluateFlip(key, flag.gatesTicked, pending?.approvals ?? [], pending?.to ?? true, enforced);
  const error = flagErrorWords(typeof sp['error'] === 'string' ? sp['error'] : undefined);
  const base = `/providers/${encodeURIComponent(key)}`;
  return (
    <>
      <h1>
        {key} <span className={`tag ${flag.on ? 'green' : ''}`}>{flag.on ? 'on' : 'off'}</span> {isMoneyFlag(key) ? <span className="tag red">money</span> : null}
      </h1>
      {error ? (
        <p className="tag red" role="alert">
          {error}
        </p>
      ) : null}
      <p className="muted">{lastChangedWords(flag, actor)}</p>
      <div className="grid">
        <div className="card">
          <h2>
            Switch-on checklist{enforced && !flag.on ? ` · ${flag.gatesTicked.length}/${gates.length}` : ''}
          </h2>
          {enforced ? null : <p>{CHECKLIST_INFO_COPY}</p>}
          {enforced && flag.on ? <p>This flag is on. The checklist starts again when it goes off, and is signed off then.</p> : null}
          {enforced && !flag.on ? <p>An admin signs off each line before this flag can go on. The note says where the evidence is: a link, a date or a document name. No passwords and no customer details.</p> : null}
          {gates.map((g) =>
            enforced && !flag.on ? (
              <Gate key={g.id} gate={g} flag={flag} action={`${base}/gate`} />
            ) : (
              <p key={g.id}>
                <span>
                  {g.label}
                  <br />
                  <span className="muted">{g.evidence}</span>
                </span>
              </p>
            ),
          )}
          <p>
            <span className="muted">Last gate: </span>
            {ownApproval ? 'an admin proposes the flip in this console, and the same or another admin approves it.' : `${APPROVALS_REQUIRED} admins approve the flip in this console.`}
          </p>
        </div>
        <div className="card">
          <h2>Flip</h2>
          {pending ? (
            <>
              <p>
                Proposed <strong>{pending.to ? 'on' : 'off'}</strong> by {pending.requestedBy} at {pending.requestedAt.slice(0, 16).replace('T', ' ')} · {ownApproval ? 'waiting for approval' : `approvals ${pending.approvals.length}/${APPROVALS_REQUIRED}`}
              </p>
              {mine && !ownApproval ? (
                <p className="muted">You proposed this. A different admin must give the second approval.</p>
              ) : (
                <form method="post" action={`${base}/flip`}>
                  <input type="hidden" name="action" value="approve" />
                  {mine ? <p className="muted">{OWN_APPROVAL_WORDS}</p> : null}
                  <button className="primary" type="submit" disabled={!evaluation.gatesComplete}>
                    Approve and apply
                  </button>
                </form>
              )}
            </>
          ) : (
            <form method="post" action={`${base}/flip`}>
              <input type="hidden" name="action" value="propose" />
              <input type="hidden" name="to" value={flag.on ? 'false' : 'true'} />
              <button className="primary" type="submit" disabled={!flag.on && !evaluation.gatesComplete}>
                Propose turning {flag.on ? 'off' : 'on'}
              </button>
            </form>
          )}
          {(pending ? pending.to : !flag.on) && !evaluation.gatesComplete ? <p className="muted">{missingGateWords(key, evaluation.missing)}</p> : null}
        </div>
        <div className="card">
          <h2>Kill switch</h2>
          <p className="muted">Proposes turning the flag off. {ownApproval ? 'The same or another admin approves it' : 'A second admin approves it'}, and the flag goes off then. It never waits for the checklist. Audited. Use it for RUN-01 provider outages and RUN-06 agent abuse.</p>
          <form method="post" action={`${base}/kill`}>
            <button className="danger" type="submit" disabled={!flag.on}>
              Propose turning off now
            </button>
          </form>
        </div>
      </div>
    </>
  );
}
