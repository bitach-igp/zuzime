// A member's risk level (T-1913, REQ-ADM-007): the level in force, the monthly send limit of each level and the open proposal.
// One compliance person proposes a change and a different one approves or turns it down; finance and admin read. Reasons are
// staff text, shown as text.
import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { format } from '@zuz/domain';
import { canApproveOwn, canDecide, canPropose, canReadRisk, isProposer, offeredTiers, REASON_MAX, riskBlockWords, riskDoneWords, riskErrorWords, TIER_WORDS, TIERS } from '../../../../src/customers/risk-tier.ts';
import { getAdminData } from '../../../../src/data/index.ts';
import { currentActor } from '../../../../src/ui/actor.ts';
import { ActionNotices, ReadFailed, tryRead } from '../../../../src/ui/read-failed.tsx';
import { ownApprovalHere, OWN_APPROVAL_WORDS } from '../../../../src/ui/own-approval.ts';

const when = (at: string): string => `${at.slice(0, 16).replace('T', ' ')} UTC`;

export default async function RiskTierPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const actor = await currentActor();
  const data = await getAdminData();
  const one = (key: string) => (typeof sp[key] === 'string' ? sp[key] : undefined);
  const error = riskErrorWords(one('error'));
  const done = riskDoneWords(one('done'));
  const read = await tryRead(async () => {
    // The customer record carries a level only while the changes are on.
    const member = await data.getCustomer(id);
    if (!member?.riskTier) notFound();
    // A role that may not read a level does not ask for it.
    const view = canReadRisk(actor) ? await data.getRiskTier(member.partyId, actor) : null;
    if (view === undefined) notFound();
    return { member, view };
  });
  if (!read) return <ReadFailed title="Risk level" path={`/customers/${encodeURIComponent(id)}/risk-tier`} query={sp} error={error} done={done} />;
  const { member, view } = read.value;
  const back = `/customers/${encodeURIComponent(member.partyId)}`;
  const header = (
    <>
      <p>
        <Link href={back}>
          ← <bdi>{member.displayName}</bdi>
        </Link>
      </p>
      <h1>
        Risk level · <bdi>{member.displayName}</bdi>
      </h1>
    </>
  );
  if (!view) {
    return (
      <>
        {header}
        <p className="muted">The details of a risk level are not shown to your role.</p>
      </>
    );
  }
  const action = `${back}/risk-tier/actions`;
  const now = new Date();
  const limits = (tier: keyof typeof view.limits) => `${format(view.limits[tier].ILS, 'en-US')} · ${format(view.limits[tier].USD, 'en-US')}`;
  const setBy = view.setBy === undefined ? undefined : view.setBy.toLowerCase() === actor.subject.toLowerCase() ? 'you' : view.setBy;
  const offered = offeredTiers(view.tier, view.raiseBlockedBy);
  const open = view.open;
  return (
    <>
      {header}
      <ActionNotices error={error} done={done} />

      <h2>In force</h2>
      <dl className="card">
        <dt>Level</dt>
        <dd>{TIER_WORDS[view.tier]}</dd>
        <dt>Set by</dt>
        <dd>{setBy ?? 'never set: New is the starting level'}</dd>
        {view.setAt ? (
          <>
            <dt>Set</dt>
            <dd>{when(view.setAt)}</dd>
          </>
        ) : null}
        {view.reason ? (
          <>
            <dt>Reason</dt>
            <dd>
              <bdi>{view.reason}</bdi>
            </dd>
          </>
        ) : null}
      </dl>

      <h2>Monthly send limit of each level</h2>
      <table>
        <thead>
          <tr>
            <th>Level</th>
            <th>Shekels</th>
            <th>Dollars</th>
          </tr>
        </thead>
        <tbody>
          {TIERS.map((t) => (
            <tr key={t}>
              <td>{TIER_WORDS[t]}</td>
              <td>{format(view.limits[t].ILS, 'en-US')}</td>
              <td>{format(view.limits[t].USD, 'en-US')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted">
        A plan’s own monthly send limit, where it has one, also applies: the lower of the two binds. A change takes effect at approval, for a raise and a lowering alike: what was already sent this month counts against the new limit, and nothing sent is reversed.
      </p>

      <h2>Proposal waiting</h2>
      {!open ? (
        <p className="muted">None.</p>
      ) : (
        <div className="card">
          <dl>
            <dt>Change</dt>
            <dd>
              {TIER_WORDS[open.from]} to {TIER_WORDS[open.to]}
            </dd>
            <dt>Limit of the level it moves from</dt>
            <dd>{limits(open.from)}</dd>
            <dt>Limit of the level proposed</dt>
            <dd>{limits(open.to)}</dd>
            <dt>Reason</dt>
            <dd>
              <bdi>{open.reason}</bdi>
            </dd>
            <dt>Proposed by</dt>
            <dd>{isProposer(open, actor) ? 'you' : open.proposedBy}</dd>
            <dt>Expires</dt>
            <dd>{when(open.expiresAt)}</dd>
          </dl>
          {open.from !== view.tier ? <p className="tag amber">The level moved since this was proposed, so it cannot be approved: turn it down and propose again.</p> : null}
          {canDecide(open, actor, now) || canApproveOwn(open, actor, now, ownApprovalHere()) ? (
            <>
              {isProposer(open, actor) ? <p className="muted">{OWN_APPROVAL_WORDS}</p> : null}
              {open.from === view.tier ? (
                <form method="post" action={action} aria-label="Approve this change">
                  <input type="hidden" name="action" value="approve" />
                  <input type="hidden" name="requestId" value={open.id} />
                  <button type="submit" className="primary">
                    Approve
                  </button>
                </form>
              ) : null}
              {isProposer(open, actor) ? null : (
                <form method="post" action={action} aria-label="Turn this change down">
                  <input type="hidden" name="action" value="reject" />
                  <input type="hidden" name="requestId" value={open.id} />
                  <label>
                    Reason to turn it down
                    <br />
                    <input name="reason" dir="auto" maxLength={REASON_MAX} required />
                  </label>{' '}
                  <button type="submit">Reject</button>
                </form>
              )}
            </>
          ) : (
            <p className="muted">{isProposer(open, actor) ? 'You proposed this one, so a different compliance person has to decide it.' : 'A compliance person other than the one who proposed it decides it.'}</p>
          )}
        </div>
      )}

      {view.raiseBlockedBy.length ? (
        <>
          <h2>A raise is not possible now</h2>
          <ul>
            {view.raiseBlockedBy.map((b) => (
              <li key={b}>{riskBlockWords(b)}</li>
            ))}
          </ul>
        </>
      ) : null}

      {!canPropose(actor) ? (
        <p className="muted">Only compliance staff propose and decide changes.</p>
      ) : open ? null : offered.length === 0 ? (
        <p className="muted">No change can be proposed now.</p>
      ) : (
        <form method="post" action={action} className="card" aria-label="Propose a change">
          <h2>Propose a change</h2>
          <p className="muted">A different compliance person approves it. One proposal waits at a time, for 7 days.</p>
          <input type="hidden" name="action" value="propose" />
          <input type="hidden" name="key" value={randomUUID()} />
          <label>
            Level
            <br />
            <select name="tier" defaultValue={offered[0]}>
              {offered.map((t) => (
                <option key={t} value={t}>
                  {TIER_WORDS[t]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Reason
            <br />
            <input name="reason" dir="auto" maxLength={REASON_MAX} required />
          </label>
          <button type="submit" className="primary">
            Propose change
          </button>
        </form>
      )}
    </>
  );
}
