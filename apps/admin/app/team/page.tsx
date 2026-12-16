// A14 Team (T-1496, REQ-AUTH-011, REQ-AUTH-012, REQ-ADM-001, ADR-020 section 5): the Zuz staff, the changes waiting for a second admin, and what an admin may do.
// An invite, a role change, a removal, a re-enrolment and a reinstatement take two admins (neither the proposer nor the person concerned approves); suspension is
// one admin, at once. The invite code an approve issues appears once, in the InviteCode card, and nowhere else. No Tab 2 screen spec exists for A14 (ASSUMED layout).
// The page writes nothing to the audit chain: the API audits every change.
import { randomUUID } from 'node:crypto';
import { getAdminData } from '../../src/data/index.ts';
import { CHANGE_WORDS, doneWords, errorWords, loadTeam, problemWords, REASON_MAX, STATUS_WORDS, type ChangeView, type Gate, type MemberView } from '../../src/team/view.ts';
import { currentActor } from '../../src/ui/actor.ts';
import { InviteCode } from './InviteCode.tsx';

const ACTION = '/team/actions';
const when = (iso: string) => iso.slice(0, 16).replace('T', ' ');

/** A one-click proposal (no body): the button, or the reason it is off. */
function Propose({ member, kind, gate, label }: { member: MemberView; kind: 'remove' | 'reenrol' | 'reinstate'; gate: Gate; label: string }) {
  if (!gate.allowed) {
    return (
      <span className="muted" data-testid={`${kind}-off-${member.id}`}>
        {label}: {gate.reason}
      </span>
    );
  }
  return (
    <form method="post" action={ACTION} className="inline">
      <input type="hidden" name="action" value="propose" />
      <input type="hidden" name="kind" value={kind} />
      <input type="hidden" name="staffId" value={member.id} />
      <input type="hidden" name="key" value={randomUUID()} />
      <button type="submit">{label}</button>
    </form>
  );
}

function Change({ c }: { c: ChangeView }) {
  return (
    <tr data-testid={`change-${c.id}`}>
      <td>{c.who}</td>
      <td>{c.label}</td>
      <td>{c.proposedBy}</td>
      <td>{when(c.expiresAt)}</td>
      <td>
        {c.canDecide ? (
          <>
            <form method="post" action={ACTION} className="inline">
              <input type="hidden" name="action" value="approve" />
              <input type="hidden" name="changeId" value={c.id} />
              <input type="hidden" name="key" value={randomUUID()} />
              <button type="submit" className="primary">
                Approve
              </button>
            </form>{' '}
            <form method="post" action={ACTION} className="inline">
              <input type="hidden" name="action" value="reject" />
              <input type="hidden" name="changeId" value={c.id} />
              <input type="hidden" name="key" value={randomUUID()} />
              <input name="reason" placeholder="Why not" maxLength={REASON_MAX} required aria-label="Reason to reject" />{' '}
              <button type="submit">Reject</button>
            </form>
          </>
        ) : c.why ? (
          <span className="muted">{c.why}</span>
        ) : null}
      </td>
    </tr>
  );
}

export default async function TeamPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const actor = await currentActor();
  const loaded = await loadTeam(await getAdminData(), actor);
  if (loaded.kind === 'forbidden') {
    return (
      <>
        <h1>Team</h1>
        <p className="tag red" role="alert">
          {loaded.copy}
        </p>
      </>
    );
  }
  const { view } = loaded;
  const error = errorWords(one('error'));
  const done = doneWords(one('done'));
  const problems = (one('problem') ?? '').split(',').map(problemWords).filter((p) => p !== undefined);
  return (
    <>
      <h1>Team</h1>
      <p className="muted">Zuz staff and what they may do. An invite, a role change, a removal, a re-enrolment or a reinstatement takes two admins: a second admin, who is not the proposer or the person concerned, approves it. Suspending is one admin, at once. At least two active admins always remain ({view.activeAdmins} now).</p>
      {error ? (
        <p className="tag red" role="alert">
          {error}
        </p>
      ) : null}
      {done ? (
        <p className={`tag ${one('done') === 'code-shown' ? 'amber' : 'green'}`} role="status">
          {done}
        </p>
      ) : null}
      <InviteCode />

      <h2>Open changes</h2>
      {view.changes.length === 0 ? (
        <p className="muted">Nothing is waiting for a second admin.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Person</th>
              <th>Change</th>
              <th>Proposed by</th>
              <th>Expires</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {view.changes.map((c) => (
              <Change key={c.id} c={c} />
            ))}
          </tbody>
        </table>
      )}

      <h2>Staff</h2>
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>E-mail</th>
            <th>Status</th>
            <th>Roles</th>
            <th>Passkeys</th>
            <th>Last sign-in</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {view.members.map((m) => (
            <tr key={m.id} data-testid={`member-${m.id}`}>
              {/* Staff text: shown as text. */}
              <td>
                {m.displayName}
                {m.isMe ? <span className="muted"> (you)</span> : null}
              </td>
              <td>{m.emailMasked}</td>
              <td>
                <span className={`tag ${m.status === 'active' ? 'green' : m.status === 'suspended' ? 'red' : 'amber'}`}>{STATUS_WORDS[m.status]}</span>
                {m.openChange ? (
                  <>
                    <br />
                    <span className="muted">Open: {m.openChange.label}</span>
                  </>
                ) : null}
              </td>
              <td>{m.roles.length ? m.roles.join(', ') : '—'}</td>
              <td>{m.passkeys}</td>
              <td>{m.lastSignInAt ? when(m.lastSignInAt) : '—'}</td>
              <td>
                <a href={`/team/${m.id}/audit`}>Audit</a>{' '}
                {view.canPropose ? (
                  <>
                    {m.roleChange.allowed ? (
                      <details>
                        <summary>{CHANGE_WORDS.roles}</summary>
                        <form method="post" action={ACTION}>
                          <input type="hidden" name="action" value="propose" />
                          <input type="hidden" name="kind" value="roles" />
                          <input type="hidden" name="staffId" value={m.id} />
                          <input type="hidden" name="key" value={randomUUID()} />
                          {view.inviteRoles.map((r) => (
                            <label key={r}>
                              <input type="checkbox" name="roles" value={r} defaultChecked={m.roles.includes(r)} disabled={r === 'admin' && m.adminLocked} /> {r}{' '}
                            </label>
                          ))}
                          {m.adminLocked ? (
                            <>
                              {/* A disabled box is not sent: the locked admin role travels with the form. */}
                              <input type="hidden" name="roles" value="admin" />
                              <span className="muted" data-testid={`admin-locked-${m.id}`}>
                                Admin stays: at least two active admins must remain.
                              </span>
                            </>
                          ) : null}
                          <button type="submit">Propose roles</button>
                        </form>
                      </details>
                    ) : (
                      <span className="muted">
                        {CHANGE_WORDS.roles}: {m.roleChange.reason}
                      </span>
                    )}{' '}
                    <Propose member={m} kind="remove" gate={m.remove} label={CHANGE_WORDS.remove} />{' '}
                    <Propose member={m} kind="reenrol" gate={m.reenrol} label={CHANGE_WORDS.reenrol} />{' '}
                    <Propose member={m} kind="reinstate" gate={m.reinstate} label={CHANGE_WORDS.reinstate} />{' '}
                    {m.suspend.allowed ? (
                      <details>
                        <summary>Suspend now</summary>
                        <form method="post" action={ACTION}>
                          <input type="hidden" name="action" value="suspend" />
                          <input type="hidden" name="staffId" value={m.id} />
                          <input type="hidden" name="key" value={randomUUID()} />
                          <input name="reason" placeholder="Why" maxLength={REASON_MAX} required aria-label={`Reason to suspend ${m.displayName}`} />{' '}
                          <label>
                            <input type="checkbox" name="confirm" value="yes" required /> Yes, suspend {m.displayName} now{m.isMe ? ' (this is you)' : ''}: their sessions end at once and only two admins can reinstate them.
                          </label>{' '}
                          <button type="submit" className="danger">
                            Suspend
                          </button>
                        </form>
                      </details>
                    ) : (
                      <span className="muted">Suspend: {m.suspend.reason}</span>
                    )}
                  </>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {view.canPropose ? (
        <>
          <h2>Invite someone</h2>
          <form method="post" action={ACTION} className="card" aria-label="Invite a staff member">
            <input type="hidden" name="action" value="propose" />
            <input type="hidden" name="kind" value="invite" />
            <input type="hidden" name="key" value={randomUUID()} />
            <div className="grid">
              <label>
                Name
                <br />
                <input name="displayName" maxLength={120} required />
              </label>
              <label>
                Work e-mail
                <br />
                <input name="email" type="email" maxLength={254} required />
              </label>
              <fieldset>
                <legend>Roles</legend>
                {view.inviteRoles.map((r) => (
                  <label key={r}>
                    <input type="checkbox" name="roles" value={r} /> {r}{' '}
                  </label>
                ))}
              </fieldset>
            </div>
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
              <button type="submit" className="primary">
                Propose invite
              </button>{' '}
              <span className="muted">No e-mail is sent. A second admin approves, and gets a code to give the person in person.</span>
            </p>
          </form>
        </>
      ) : (
        <p className="muted">Only Zuz admins propose changes.</p>
      )}
    </>
  );
}
