// An institution's credit limits (T-1799, REQ-INS-008): how far below zero an allowance run may take its balance. One admin
// proposes a limit and a different admin approves it; everyone else reads. A proposal's reason is staff text, shown as text.
// Credit follows the KYB decision (ADR-017): while it is closed no limit is proposed, approved or drawn.
import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getAdminData } from '../../../../src/data/index.ts';
import { canApprove, creditDoneWords, creditErrorWords, isAdmin, limitProblem, limitProblemWords, REASON_MAX } from '../../../../src/institutions/credit-limits.ts';
import { capabilities } from '../../../../src/institutions/kyb.ts';
import { money$ } from '../../../../src/institutions/view.ts';
import { currentActor } from '../../../../src/ui/actor.ts';
import { ActionNotices, ReadFailed, tryRead } from '../../../../src/ui/read-failed.tsx';
import { ownApprovalHere, OWN_APPROVAL_WORDS } from '../../../../src/ui/own-approval.ts';

const when = (at: string): string => `${at.slice(0, 16).replace('T', ' ')} UTC`;

export default async function CreditLimitsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const actor = await currentActor();
  const data = await getAdminData();
  const read = await tryRead(async () => {
    const inst = await data.getInstitution(id, actor);
    if (!inst) notFound();
    const [recorded, kyb] = await Promise.all([data.listCreditLimits(id, actor), data.getKyb(id, actor).catch(() => undefined)]);
    return { inst, ...recorded, kyb };
  });
  const one = (key: string) => (typeof sp[key] === 'string' ? sp[key] : undefined);
  const error = creditErrorWords(one('error'));
  const done = creditDoneWords(one('done'));
  const problems = (one('problem') ?? '').split(',').map((p) => limitProblem(p)).filter((p) => p !== undefined);
  if (!read) return <ReadFailed title="Credit limits" path={`/institutions/${encodeURIComponent(id)}/credit-limits`} query={sp} error={error} done={done} problems={problems.map(limitProblemWords)} />;
  const { inst, limits, pending, kyb } = read.value;
  // Unknown when the record cannot be read: the forms stay, and the API decides.
  const credit = kyb ? capabilities(kyb).find((c) => c.capability === 'credit') : undefined;
  const closed = credit?.open === false;
  const action = `/institutions/${encodeURIComponent(inst.id)}/credit-limits/actions`;
  const now = new Date();
  return (
    <>
      <p>
        <Link href={`/institutions/${encodeURIComponent(inst.id)}`}>← {inst.name}</Link>
      </p>
      <h1>
        Credit limits · {inst.name} <span className="tag">{inst.market}</span>
      </h1>
      {closed ? (
        <p className="tag red">Credit is not available: it is {credit.why}. No limit can be proposed or approved, and none can be drawn.</p>
      ) : credit ? (
        <p>An allowance run may take the balance down to minus the limit. Payouts never use it.</p>
      ) : (
        <p className="tag amber">The KYB record could not be read, so it is unknown whether credit is available. While it is, an allowance run may take the balance down to minus the limit; payouts never use it.</p>
      )}
      <ActionNotices error={error} done={done} />

      <h2>{credit?.open ? 'In force' : 'Recorded limits'}</h2>
      <table>
        <thead>
          <tr>
            <th>Currency</th>
            <th>Limit</th>
            <th>Set</th>
          </tr>
        </thead>
        <tbody>
          {limits.map((l) => (
            <tr key={l.currency}>
              <td>{l.currency}</td>
              <td>{money$(l.limit)}</td>
              <td>{l.setAt ? when(l.setAt) : 'never set'}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2>Proposals waiting for a second admin</h2>
      {pending.length === 0 ? <p className="muted">None.</p> : null}
      {pending.map((p) => {
        const current = limits.find((l) => l.currency === p.limit.currency);
        return (
          <div key={p.id} className="card">
            <dl>
              <dt>Proposed limit</dt>
              <dd>{money$(p.limit)}</dd>
              <dt>Reason</dt>
              <dd>
                <bdi>{p.reason}</bdi>
              </dd>
              <dt>Proposed by</dt>
              <dd>{p.proposedBy === actor.subject ? 'you' : p.proposedBy}</dd>
              <dt>Expires</dt>
              <dd>{when(p.expiresAt)}</dd>
            </dl>
            {closed ? (
              <p className="muted">It cannot be approved while credit is closed.</p>
            ) : canApprove(p, actor, now, ownApprovalHere()) ? (
              <form method="post" action={action} aria-label="Approve this limit">
                <input type="hidden" name="action" value="approve" />
                <input type="hidden" name="requestId" value={p.id} />
                {p.proposedBy === actor.subject ? <p className="muted">{OWN_APPROVAL_WORDS}</p> : null}
                <p>{`Approving changes the ${p.limit.currency} limit from ${current ? money$(current.limit) : 'one never set'}${current && !current.setAt ? ' (never set)' : ''} to ${money$(p.limit)}.`}</p>
                <button type="submit" className="primary">
                  Approve
                </button>
              </form>
            ) : (
              <p className="muted">{p.proposedBy === actor.subject ? 'You proposed this one, so a different admin has to approve it.' : 'An admin other than the one who proposed it approves it.'}</p>
            )}
          </div>
        );
      })}

      {closed ? null : isAdmin(actor) ? (
        <form method="post" action={action} className="card" aria-label="Propose a limit">
          <h2>Propose a limit</h2>
          <p className="muted">A different admin approves it. Zero closes the credit line.</p>
          <input type="hidden" name="action" value="propose" />
          <input type="hidden" name="key" value={randomUUID()} />
          <label>
            Currency
            <br />
            <select name="currency" defaultValue={inst.market === 'US' ? 'USD' : 'ILS'} aria-invalid={problems.includes('currency')}>
              <option value="ILS">ILS</option>
              <option value="USD">USD</option>
            </select>
          </label>
          <label>
            Limit
            <br />
            <input name="amount" required maxLength={26} inputMode="decimal" placeholder="20,000.00" autoComplete="off" aria-invalid={problems.includes('amount')} />
          </label>
          <label>
            Reason
            <br />
            <input name="reason" required maxLength={REASON_MAX} aria-invalid={problems.some((p) => p.startsWith('reason'))} />
          </label>
          {problems.length ? (
            <ul role="alert">
              {problems.map((p) => (
                <li key={p} className="tag red">
                  {limitProblemWords(p)}
                </li>
              ))}
            </ul>
          ) : null}
          <button type="submit">Propose limit</button>
        </form>
      ) : (
        <p className="muted">Only Zuz admins propose and approve credit limits.</p>
      )}
    </>
  );
}
