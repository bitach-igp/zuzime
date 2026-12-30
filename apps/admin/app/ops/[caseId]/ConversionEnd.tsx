// T-1970 (REQ-FX-001, REQ-ADM-002): ending a conversion whose reserve a ledger correction returned. The requests made for it, and the form
// for a new one. One finance person asks with what the vendor's statement shows, two others approve; the API holds every rule and each
// write takes a step-up. What staff typed is shown as text.
import { randomUUID } from 'node:crypto';
import type { AdminActor, FxConversionEndRow } from '../../../src/data/types.ts';
import { money$ } from '../../../src/institutions/view.ts';
import type { KnownFill } from '../../../src/ops/view.ts';
import { NOTE_MAX } from '../../../src/ops/view.ts';
import { ownApprovalHere, OWN_APPROVAL_WORDS } from '../../../src/ui/own-approval.ts';

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const stateWords = (e: FxConversionEndRow, now: Date): string => {
  if (e.ended) return e.ended.state === 'settled' ? 'ended as converted' : 'ended as not converted';
  if (e.status === 'rejected') return 'turned down';
  if (e.status === 'approved') return 'approved, not ended';
  return e.status === 'expired' || e.expiresAt <= now.toISOString() ? 'expired' : 'waiting';
};

export function ConversionEnd({ action, transferId, open, ends, actor, fill }: { action: string; transferId: string; open: boolean; ends: FxConversionEndRow[]; actor: AdminActor; fill?: KnownFill | undefined }) {
  const now = new Date();
  return (
    <div className="card">
      <h2>End this conversion</h2>
      <p className="muted">
        Conversion {transferId}. It moves no money: the ledger says whether it ends as converted or not. A fill that nothing books opens a case of its own.
      </p>
      {fill ? (
        <p>
          The vendor’s answer is on record: a fill of {money$(fill.total)} at {fill.rate}. It cannot be ended as “no fill”.
        </p>
      ) : null}
      {ends.map((e) => {
        const state = stateWords(e, now);
        const own = same(e.requestedBy, actor.subject);
        const waiting = state === 'waiting';
        return (
          <div key={e.id}>
            <p>
              <span className="tag">{state}</span> {e.approvals} of {e.required} approvals. Asked by {own ? 'you' : e.requestedBy}. The vendor {e.vendorFilled ? 'filled it' : 'did not fill it'}; statement <bdi>{e.statementReference}</bdi>: <bdi>{e.reason}</bdi>
            </p>
            {state === 'approved, not ended' ? <p className="muted">It was approved, but the conversion could not be ended on it. It cannot be withdrawn and changes nothing by waiting: approve it again once what stopped it is put right, or ask with a new request.</p> : null}
            {open && (waiting || state === 'approved, not ended') && (!own || ownApprovalHere()) ? (
              <form method="post" action={action} aria-label="Approve ending this conversion">
                <input type="hidden" name="action" value="fx_end_approve" />
                {own ? <p className="muted">{OWN_APPROVAL_WORDS}</p> : null}
                <input type="hidden" name="id" value={e.id} />
                <button type="submit" className="primary">
                  Approve
                </button>
              </form>
            ) : null}
            {open && waiting ? (
              <form method="post" action={action} aria-label={own ? 'Withdraw this request' : 'Turn this request down'}>
                <input type="hidden" name="action" value="fx_end_reject" />
                <input type="hidden" name="id" value={e.id} />
                <label>
                  Reason
                  <br />
                  <input name="reason" dir="auto" maxLength={NOTE_MAX} required />
                </label>{' '}
                <button type="submit">{own ? 'Withdraw' : 'Turn down'}</button>
              </form>
            ) : null}
          </div>
        );
      })}
      {open ? (
        <form method="post" action={action} aria-label="Ask to end this conversion">
          <input type="hidden" name="action" value="fx_end_propose" />
          <input type="hidden" name="key" value={randomUUID()} />
          <fieldset>
            <legend>The vendor’s statement shows</legend>
            <label>
              <input type="radio" name="vendorFilled" value="yes" required /> a fill
            </label>{' '}
            <label>
              <input type="radio" name="vendorFilled" value="no" required disabled={fill !== undefined} /> no fill
            </label>
          </fieldset>
          <p>
            <label>
              Statement reference
              <br />
              <input name="statementReference" dir="auto" maxLength={200} required />
            </label>
          </p>
          <p>
            <label>
              Why
              <br />
              <input name="reason" dir="auto" maxLength={NOTE_MAX} required />
            </label>
          </p>
          <button type="submit" className="primary">
            Ask to end it
          </button>{' '}
          <span className="muted">Nothing changes until two other finance people approve.</span>
        </form>
      ) : null}
    </div>
  );
}
