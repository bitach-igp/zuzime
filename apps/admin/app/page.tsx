// Home: the queues at a glance.
import { queue } from '../src/compliance/alerts.ts';
import { complaintSla } from '../src/compliance/sla.ts';
import { getAdminData } from '../src/data/index.ts';
import { providerRows } from '../src/providers/bindings.ts';
import { currentActor } from '../src/ui/actor.ts';
import { readHome } from '../src/ui/home.ts';

export default async function HomePage() {
  const data = await getAdminData();
  const now = new Date();
  const actor = await currentActor();
  const { alerts, complaints, bindings, flags } = await readHome(data, actor.roles);
  const open = complaints === 'restricted' ? [] : complaints.filter((c) => c.status === 'open' || c.status === 'acknowledged').map((c) => complaintSla(c, now));
  const rows = providerRows(bindings, flags);
  return (
    <>
      <h1>Today</h1>
      <div className="stats">
        <div className="stat">
          <h2>Compliance alerts</h2>
          <div className="value">{alerts === 'restricted' ? '—' : queue(alerts).length}</div>
          <p className="muted">{alerts === 'restricted' ? 'not shown to your role' : <>waiting · <a href="/compliance">open the queue</a></>}</p>
        </div>
        <div className="stat">
          <h2>Complaints</h2>
          <div className="value">{complaints === 'restricted' ? '—' : open.length}</div>
          <p className="muted">
            {complaints === 'restricted' ? (
              'not shown to your role'
            ) : (
              <>
                open · <span className="tag red">{open.filter((s) => s.resolveColour === 'red' || s.resolveColour === 'breached').length} red</span> · <a href="/compliance/complaints">SLA board</a>
              </>
            )}
          </p>
        </div>
        <div className="stat">
          <h2>Providers</h2>
          <div className="value">{rows.filter((r) => r.status === 'live').length}</div>
          <p className="muted">
            live · {rows.filter((r) => r.status === 'degraded').length} degraded · {flags.filter((f) => f.pendingFlip).length} flips awaiting a second approval · <a href="/providers">providers and flags</a>
          </p>
        </div>
      </div>
    </>
  );
}
