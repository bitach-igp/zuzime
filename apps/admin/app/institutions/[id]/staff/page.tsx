// An institution's staff (T-1801, REQ-ADM-004): who works for it, and the finance and admin roles waiting for a second admin. Admins
// add, remove, approve and end a sign-in link (T-1817); other staff read. Phones are shown as the API masks them. Reasons are staff text, shown as text.
import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getAdminData } from '../../../../src/data/index.ts';
import { askedBy, canApprove, canEndSsoLink, canManageStaff, isOnlyActiveAdmin, LEAVE_NO_ADMIN_REMOVE_WORDS, LEAVE_NO_ADMIN_ROLE_WORDS, STAFF_ROLES, staffDoneWords, staffErrorWords, staffProblem, staffProblemWords } from '../../../../src/institutions/staff.ts';
import { currentActor } from '../../../../src/ui/actor.ts';
import { ActionNotices, ReadFailed, tryRead } from '../../../../src/ui/read-failed.tsx';
import { ownApprovalHere, OWN_APPROVAL_WORDS } from '../../../../src/ui/own-approval.ts';

export default async function InstitutionStaffPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const actor = await currentActor();
  const data = await getAdminData();
  const read = await tryRead(() => data.getInstitution(id, actor));
  const one = (key: string) => (typeof sp[key] === 'string' ? sp[key] : undefined);
  const error = staffErrorWords(one('error'));
  const done = staffDoneWords(one('done'), one('sessions'));
  const problems = (one('problem') ?? '').split(',').map(staffProblem).filter((p) => p !== undefined);
  if (!read) return <ReadFailed title="Staff" path={`/institutions/${encodeURIComponent(id)}/staff`} query={sp} error={error} done={done} problems={problems.map(staffProblemWords)} />;
  const inst = read.value;
  if (!inst) notFound();
  const base = `/institutions/${encodeURIComponent(inst.id)}`;
  const action = `${base}/staff/actions`;
  const manages = canManageStaff(actor);
  const now = new Date();
  const onlyAdmin = inst.staff.find((s) => isOnlyActiveAdmin(s, inst.staff));
  // The API also leaves out an admin whose account is closed, so after its refusal every active admin's form has the box.
  const refusedLast = one('error') === 'LAST_ADMIN';
  const who = (partyId: string) => inst.staff.find((s) => s.partyId === partyId)?.phoneMasked ?? partyId;
  return (
    <>
      <p>
        <Link href={base}>
          ← <bdi>{inst.name}</bdi>
        </Link>
      </p>
      <h1>
        Staff · <bdi>{inst.name}</bdi> <span className="tag">{inst.market}</span>
      </h1>
      <ActionNotices error={error} done={done} problems={problems.map(staffProblemWords)} />

      <h2>Open grants</h2>
      {inst.pendingGrants.length === 0 ? <p className="muted">No role is waiting for a second admin.</p> : null}
      {inst.pendingGrants.map((g) => (
        <div key={g.id} className="card">
          <h3>
            {who(g.partyId)} · {g.role}
          </h3>
          <dl>
            <dt>Party id</dt>
            <dd>{g.partyId}</dd>
            <dt>Reason</dt>
            <dd>
              <bdi>{g.reason}</bdi>
            </dd>
            <dt>Asked by</dt>
            <dd>{askedBy(g, inst.staff, actor)}</dd>
            <dt>Expires</dt>
            <dd>{g.expiresAt.slice(0, 16).replace('T', ' ')} UTC</dd>
          </dl>
          {inst.staff.some((s) => s.partyId === g.partyId && s.active) ? null : <p className="tag amber">This person is not active staff now: approving makes them active staff with this role.</p>}
          {g.partyId === onlyAdmin?.partyId && g.role !== 'admin' ? (
            <p className="tag amber">
              {g.leavesNoAdmin
                ? 'This is the only active admin: approving replaces that role and leaves the institution with no admin.'
                : 'This is the only active admin, and this grant did not ask to leave the institution with no admin: approving is refused. To go ahead, add the role again below and tick the box.'}
            </p>
          ) : null}
          {canApprove(g, actor, now, ownApprovalHere()) ? (
            <form method="post" action={action} aria-label="Approve this grant">
              <input type="hidden" name="action" value="approve" />
              <input type="hidden" name="grantId" value={g.id} />
              {askedBy(g, inst.staff, actor) === 'you' ? <p className="muted">{OWN_APPROVAL_WORDS}</p> : null}
              <button type="submit" className="primary">
                Approve
              </button>
            </form>
          ) : (
            <p className="muted">A different admin approves it than the one who asked.</p>
          )}
        </div>
      ))}

      <h2>Staff · {inst.activeStaff} active</h2>
      {manages ? (
        <p className="muted">Removing ends their access to this institution at once: their next action for it is refused, the institution sign-in no longer lets them in, and their open grants here end. Their sessions are not ended: they stay signed in to Zuz as a member.</p>
      ) : null}
      {inst.staff.some((s) => canEndSsoLink(s, actor)) ? (
        <p className="muted">End the link ends the institution sign-in link, and every session of that person ends, on every device. They can still sign in with their passkey while they are staff.</p>
      ) : null}
      {inst.staff.length === 0 ? (
        <p className="muted">No staff yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Member</th>
              <th>Role</th>
              <th>Status</th>
              <th>Remove</th>
            </tr>
          </thead>
          <tbody>
            {inst.staff.map((s) => (
              <tr key={s.partyId}>
                <td>{s.phoneMasked ?? s.partyId}</td>
                <td>{s.role}</td>
                <td>
                  {s.active ? <span className="tag green">active</span> : <span className="muted">removed</span>}
                  {s.ssoLinked ? (
                    <>
                      {' '}
                      <span className="tag">institution sign-in linked</span>
                    </>
                  ) : null}
                  {canEndSsoLink(s, actor) ? (
                    <form method="post" action={action} className="inline" aria-label={`End the sign-in link of ${s.phoneMasked ?? s.partyId}`}>
                      <input type="hidden" name="action" value="unlink" />
                      <input type="hidden" name="partyId" value={s.partyId} />
                      <input name="reason" dir="auto" maxLength={500} required placeholder="Reason" aria-label="Reason to end the link" /> <button type="submit">End the link</button>
                    </form>
                  ) : null}
                </td>
                <td>
                  {manages && s.active ? (
                    <form method="post" action={action} className="inline" aria-label={`Remove ${s.phoneMasked ?? s.partyId}`}>
                      <input type="hidden" name="action" value="remove" />
                      <input type="hidden" name="partyId" value={s.partyId} />
                      {isOnlyActiveAdmin(s, inst.staff) ? <span className="tag amber">The institution’s only active admin: removing leaves it with none.</span> : null}{' '}
                      <input name="reason" dir="auto" maxLength={500} required placeholder="Reason" aria-label="Reason to remove" /> <button type="submit">Remove</button>
                      {isOnlyActiveAdmin(s, inst.staff) || (refusedLast && s.role === 'admin') ? (
                        <label>
                          <input type="checkbox" name="leavesNoAdmin" value="yes" /> {LEAVE_NO_ADMIN_REMOVE_WORDS}
                        </label>
                      ) : null}
                    </form>
                  ) : (
                    '—'
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {manages ? (
        <form method="post" action={action} className="card" aria-label="Add staff">
          <h2>Add staff</h2>
          <p className="muted">
            The staff role applies at once. Finance and admin apply when a different admin approves. A role for someone already on the list replaces the one they hold.
          </p>
          {onlyAdmin ? (
            <p className="tag amber">{`${onlyAdmin.phoneMasked ?? onlyAdmin.partyId} is the only active admin: adding them here as staff or finance replaces that role and leaves the institution with no admin.`}</p>
          ) : null}
          <input type="hidden" name="action" value="add" />
          <input type="hidden" name="key" value={randomUUID()} />
          <div className="grid">
            <label>
              Party id
              <br />
              <input name="partyId" maxLength={36} required autoComplete="off" spellCheck={false} />
            </label>
            <label>
              Role
              <br />
              <select name="role" defaultValue="staff">
                {STAFF_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Reason
              <br />
              <input name="reason" dir="auto" maxLength={500} required />
            </label>
          </div>
          {onlyAdmin || refusedLast ? (
            <label>
              <input type="checkbox" name="leavesNoAdmin" value="yes" /> {LEAVE_NO_ADMIN_ROLE_WORDS}
            </label>
          ) : null}
          <button type="submit" className="primary">
            Add staff
          </button>
        </form>
      ) : (
        <p className="muted">Only admins add, remove and approve institution staff.</p>
      )}
    </>
  );
}
