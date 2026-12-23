// A03 complaints with SLA timers (T-0904, REQ-CMP-002): acknowledge 2 business days, resolve 15.
// Red from day 13. Export for the bank in one click.
import { unstable_rethrow } from 'next/navigation';
import { canLogComplaint, CHANNELS, complaintDoneWords, complaintErrorWords, complaintProblemWords, FORM_HIDDEN_WORDS, LIST_UNREAD_WORDS } from '../../../src/compliance/forms.ts';
import { complaintSla, RESOLVE_BUSINESS_DAYS, sortBySla } from '../../../src/compliance/sla.ts';
import { getAdminData } from '../../../src/data/index.ts';
import { currentActor } from '../../../src/ui/actor.ts';

export default async function ComplaintsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const one = (key: string) => (typeof sp[key] === 'string' ? sp[key] : undefined);
  const error = complaintErrorWords(one('error'));
  const done = complaintDoneWords(one('done'));
  const problems = (one('problem') ?? '').split(',').map(complaintProblemWords).filter((p) => p !== undefined);
  const actor = await currentActor();
  const now = new Date();
  // A send lands here, so any failure of the read keeps the page and its words; Next's own redirect and not-found pass through.
  let rows: ReturnType<typeof sortBySla> | undefined;
  try {
    rows = sortBySla((await (await getAdminData()).listComplaints()).map((c) => ({ c, sla: complaintSla(c, now) })));
  } catch (e) {
    unstable_rethrow(e);
  }
  // With no list after an unknown outcome nobody can tell whether the complaint is already there.
  const formHidden = !rows && one('error') === 'OUTCOME_UNKNOWN';
  return (
    <>
      <h1>Complaints</h1>
      {error ? (
        <p className="tag red" role="alert">
          {error}
        </p>
      ) : null}
      {done ? (
        <p className="tag green" role="status">
          {done}
        </p>
      ) : null}
      {problems.length ? (
        <ul role="alert">
          {problems.map((p) => (
            <li key={p} className="tag red">
              {p}
            </li>
          ))}
        </ul>
      ) : null}
      <p>
        Acknowledge within 2 business days, resolve within {RESOLVE_BUSINESS_DAYS}. Rows turn amber at day 10 and red at day 13. <a className="button" href="/compliance/complaints/export">Export for the bank (CSV)</a>
      </p>
      {rows ? (
        <table>
          <thead>
            <tr>
              <th>SLA</th>
              <th>Opened</th>
              <th>Days open</th>
              <th>Acknowledge</th>
              <th>Resolve by</th>
              <th>Channel · category</th>
              <th>Summary</th>
              <th>Owner</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ c, sla }) => (
              <tr key={c.id}>
                <td>
                  <span className={`tag ${sla.resolveColour}`}>{sla.resolveColour}</span>
                </td>
                <td>{c.openedAt.slice(0, 10)}</td>
                <td>{sla.businessDaysOpen}</td>
                <td>{c.acknowledgedAt ? <span className={`tag ${sla.ackMet ? 'green' : 'red'}`}>{sla.ackMet ? 'on time' : 'late'}</span> : <span className={`tag ${sla.ackBreached ? 'red' : 'amber'}`}>due {sla.ackDue.slice(0, 10)}</span>}</td>
                <td>{sla.resolveDue.slice(0, 10)}</td>
                <td>
                  {c.channel} · {c.category} {c.escalatedToBank ? <span className="tag amber">bank</span> : null}
                </td>
                {/* Member text: shown as text. */}
                <td>{c.summary}</td>
                <td>{c.owner ?? '—'}</td>
                <td>
                  {c.status === 'open' ? (
                    <form method="post" action={`/compliance/complaints/${encodeURIComponent(c.id)}/ack`} className="inline">
                      <button type="submit">Acknowledge</button>
                    </form>
                  ) : null}{' '}
                  {c.status === 'open' || c.status === 'acknowledged' ? (
                    <form method="post" action={`/compliance/complaints/${encodeURIComponent(c.id)}/resolve`} className="inline">
                      <button type="submit" className="primary">
                        Resolve
                      </button>
                    </form>
                  ) : (
                    <span className="muted">{c.status}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="tag red" role="alert">
          {LIST_UNREAD_WORDS}
        </p>
      )}
      {canLogComplaint(actor) && formHidden ? <p className="muted">{FORM_HIDDEN_WORDS}</p> : null}
      {canLogComplaint(actor) && !formHidden ? (
        <form method="post" action="/compliance/complaints/actions" className="card" aria-label="Log a complaint">
          <h2>Log a complaint</h2>
          <input type="hidden" name="action" value="log" />
          <div className="grid">
            <label>
              Party id
              <br />
              <input name="partyId" dir="ltr" maxLength={36} autoComplete="off" required />
            </label>
            <label>
              How it reached us
              <br />
              <select name="channel" defaultValue="phone">
                {CHANNELS.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Category
              <br />
              <input name="category" dir="auto" maxLength={80} autoComplete="off" required />
            </label>
            <label>
              Received, in UTC (not your local time). It is now {now.toISOString().slice(0, 16).replace('T', ' ')} UTC
              <br />
              <input name="receivedAt" type="datetime-local" maxLength={23} required />
            </label>
          </div>
          <label>
            Summary
            <br />
            <textarea name="summary" dir="auto" rows={5} maxLength={1000} autoComplete="off" required />
          </label>
          <label>
            <input type="checkbox" name="escalatedToBank" value="yes" /> Escalated to the bank
          </label>
          <p>
            <button type="submit" className="primary">
              Log complaint
            </button>
          </p>
        </form>
      ) : null}
    </>
  );
}
