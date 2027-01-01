// A07 Providers & Flags (T-0902): every port with its binding in each market (T-0913), the flags that
// gate it (club-wide), release gate progress, pending two-person flips, and the kill switch. The flags no
// port row shows are listed under the table (T-2325).
import { getConfig } from '../../src/config.ts';
import { getAdminData } from '../../src/data/index.ts';
import { otherFlagRows, providerRows, type FlagRow } from '../../src/providers/bindings.ts';
import { FLAG_AUDIT_EMPTY_COPY, FLAG_AUDIT_RESTRICTED_COPY, FLAG_AUDIT_UNAVAILABLE_COPY, loadFlagAudit } from '../../src/providers/audit-view.ts';
import { CHECKLIST_INFO_COPY, checklistEnforced } from '../../src/providers/release-gates.ts';
import { currentActor } from '../../src/ui/actor.ts';
import { ownApprovalHere } from '../../src/ui/own-approval.ts';

/** One flag of a list: the link to its page, on or off, its gates and a pending approval. */
function FlagLine({ flag: f }: { flag: FlagRow }) {
  return (
    <>
      <a href={`/providers/${encodeURIComponent(f.key)}`}>{f.key}</a> <span className={`tag ${f.on ? 'green' : ''}`}>{f.on ? 'on' : 'off'}</span>{' '}
      <span className="muted">
        gates {f.gatesTicked}/{f.gatesTotal}
      </span>
      {f.pending ? <span className="tag amber">{ownApprovalHere() ? 'waiting for approval' : 'waiting for a second admin'}</span> : null}
    </>
  );
}

export default async function ProvidersPage() {
  const data = await getAdminData();
  const flags = await data.listFlags();
  const rows = providerRows(await data.listBindings(), flags);
  const others = otherFlagRows(rows, flags);
  const audit = await loadFlagAudit(data, await currentActor());
  const own = ownApprovalHere();
  return (
    <>
      <h1>Providers and flags</h1>
      <p className="muted">{checklistEnforced(getConfig().ADMIN_ENVIRONMENT) ? `A flag goes to 100% only when every gate of its checklist is signed off and ${own ? 'an approval follows the proposal' : 'two admins approve'}.` : `A flag goes to 100% when ${own ? 'an admin proposes it and the same or another admin approves it' : 'two admins approve'}. ${CHECKLIST_INFO_COPY}`} The kill switch proposes turning a flag off: {own ? 'the same or another admin approves it' : 'a second admin approves it'}, and it never waits for the checklist.</p>
      {audit.kind === 'ok' && audit.restricted ? <p className="muted">{FLAG_AUDIT_RESTRICTED_COPY}</p> : null}
      <table>
        <thead>
          <tr>
            <th>Port</th>
            <th>Market</th>
            <th>Binding</th>
            <th>Status</th>
            <th>Contract nights</th>
            <th>Flags</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.capability}:${r.market}`}>
              <td>
                <strong>{r.port}</strong>
                <br />
                <span className="muted">
                  {r.capability} · {r.direction} · vendors: {r.vendors.join(', ')}
                </span>
              </td>
              <td>{r.market}</td>
              <td>{r.binding}</td>
              <td>
                <span className={`tag ${r.status}`}>{r.status}</span>
              </td>
              <td>{r.contractGreenNights}/7</td>
              <td>
                {r.flags.map((f) => (
                  <div key={f.key}>
                    <FlagLine flag={f} />
                  </div>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {others.length > 0 ? (
        <>
          <h2>Other flags</h2>
          <p className="muted">Flags that no row above shows.</p>
          <table>
            <thead>
              <tr>
                <th>Flag</th>
              </tr>
            </thead>
            <tbody>
              {others.map((f) => (
                <tr key={f.key}>
                  <td>
                    <FlagLine flag={f} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
      <h2>Recent flag changes</h2>
      {audit.kind === 'unavailable' ? <p className="muted">{FLAG_AUDIT_UNAVAILABLE_COPY}</p> : null}
      {audit.kind === 'ok' && !audit.restricted && audit.rows.length === 0 ? <p className="muted">{FLAG_AUDIT_EMPTY_COPY}</p> : null}
      {audit.kind === 'ok' && audit.rows.length > 0 ? (
        <table>
          <thead>
            <tr>
              <th>Time (Israel)</th>
              <th>Action</th>
              <th>Flag</th>
              <th>Reason</th>
              <th>By</th>
            </tr>
          </thead>
          <tbody>
            {audit.rows.map((r, i) => (
              <tr key={`${r.at}:${r.flag}:${i}`}>
                <td>{r.at}</td>
                <td>{r.action}</td>
                <td>{r.flag}</td>
                <td>{r.reason}</td>
                <td>{r.actorHref ? <a href={r.actorHref}>{r.actor}</a> : r.actor}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </>
  );
}
