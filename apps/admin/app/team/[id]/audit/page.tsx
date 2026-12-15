// T-1626 (REQ-ADM-001, REQ-AUTH-011): one staff member's audit chain rows, newest first, and "Verify the chain". Read only: nothing is written.
// Reasons, payloads and names are text; React escapes them and nothing here renders HTML from them.
import { notFound } from 'next/navigation';
import { getAdminData } from '../../../../src/data/index.ts';
import { loadStaffAudit } from '../../../../src/team/audit-view.ts';
import { STATUS_WORDS } from '../../../../src/team/view.ts';
import { currentActor } from '../../../../src/ui/actor.ts';

export default async function StaffAuditPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const loaded = await loadStaffAudit(await getAdminData(), id, await currentActor());
  if (loaded.kind === 'notfound') notFound();
  if (loaded.kind === 'forbidden') {
    return (
      <>
        <h1>Audit</h1>
        <p className="tag red" role="alert">
          {loaded.copy}
        </p>
      </>
    );
  }
  const { view } = loaded;
  const v = view.verdict;
  return (
    <>
      <h1>
        Audit: {view.name}
        {view.status ? <span className="muted"> · {STATUS_WORDS[view.status]}</span> : null}
      </h1>
      <p>
        <a href="/team">Back to Team</a>
      </p>
      <h2>Verify the chain</h2>
      <p className={`tag ${v.ok ? 'green' : 'red'}`} role="status">
        {v.ok ? `The chain is intact (${v.entries} entries).` : `The chain is broken at sequence ${v.brokenAtSeq ?? 'unknown'}${v.reason ? `: ${v.reason}` : ''}.`}
      </p>
      <h2>Entries, newest first</h2>
      {view.rows.length === 0 ? (
        <p className="muted">No entries.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Time (Jerusalem)</th>
              <th>What happened</th>
              <th>By</th>
              <th>Reason</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {view.rows.map((r) => (
              <tr key={r.seq} data-testid={`audit-${r.seq}`}>
                <td>{r.at}</td>
                <td>
                  {r.label} <span className="muted">({r.action})</span>
                </td>
                <td>{r.actor}</td>
                <td>{r.reason}</td>
                <td>{r.payload}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
