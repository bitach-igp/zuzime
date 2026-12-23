// A02 Compliance alerts queue (T-0904): severity first, then age; decide with a note.
import { ageHours, ALERT_LABEL, queue } from '../../src/compliance/alerts.ts';
import { TIER_WORDS } from '../../src/customers/risk-tier.ts';
import { canRecordOptOut } from '../../src/compliance/forms.ts';
import { getAdminData } from '../../src/data/index.ts';
import { AdminDataError } from '../../src/data/types.ts';
import { currentActor } from '../../src/ui/actor.ts';

export default async function CompliancePage() {
  const now = new Date();
  const data = await getAdminData();
  const alerts = queue(await data.listAlerts());
  const actor = await currentActor();
  // Undefined while the changes are off; a list that cannot be read leaves the alerts queue usable.
  let proposals;
  let unread = false;
  try {
    proposals = await data.listRiskTierProposals(actor);
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    unread = true;
  }
  return (
    <>
      <h1>Compliance alerts</h1>
      <p>
        <a href="/compliance/complaints">Complaints and SLA board</a>
        {canRecordOptOut(actor) ? (
          <>
            {' · '}
            <a href="/compliance/opt-outs">Phone opt-outs</a>
          </>
        ) : null}
      </p>
      <table>
        <thead>
          <tr>
            <th>Severity</th>
            <th>Kind</th>
            <th>Summary</th>
            <th>Customer</th>
            <th>Age</th>
            <th>Status</th>
            <th>Decision</th>
          </tr>
        </thead>
        <tbody>
          {alerts.map((a) => (
            <tr key={a.id}>
              <td>
                <span className={`tag ${a.severity}`}>{a.severity}</span>
              </td>
              <td>{ALERT_LABEL[a.kind]}</td>
              {/* Summary may quote member or merchant text: rendered as text. */}
              <td>{a.summary}</td>
              <td>{a.partyId ? <a href={`/customers/${encodeURIComponent(a.partyId)}`}>open 360</a> : '—'}</td>
              <td>{ageHours(a, now)} h</td>
              <td>{a.status}</td>
              <td>
                <form method="post" action={`/compliance/alerts/${encodeURIComponent(a.id)}`} className="inline">
                  <input name="note" placeholder="note" required maxLength={500} />{' '}
                  <button name="decision" value="cleared" type="submit">
                    Clear
                  </button>{' '}
                  <button name="decision" value="in_review" type="submit">
                    Review
                  </button>{' '}
                  <button name="decision" value="escalated" type="submit" className="danger">
                    Escalate
                  </button>
                </form>
              </td>
            </tr>
          ))}
          {alerts.length === 0 ? (
            <tr>
              <td colSpan={7} className="muted">
                Queue empty.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
      {unread ? <p className="tag amber">The open risk level proposals could not be read.</p> : null}
      {proposals ? (
        <>
          <h2>Risk level proposals</h2>
          {proposals.length === 0 ? <p className="muted">None waiting.</p> : null}
          {proposals.map((p) => (
            <p key={p.id}>
              {TIER_WORDS[p.from]} to {TIER_WORDS[p.to]} · <bdi>{p.reason}</bdi> · expires {p.expiresAt.slice(0, 16).replace('T', ' ')} UTC ·{' '}
              <a href={`/customers/${encodeURIComponent(p.partyId)}/risk-tier`}>open</a>
            </p>
          ))}
        </>
      ) : null}
    </>
  );
}
