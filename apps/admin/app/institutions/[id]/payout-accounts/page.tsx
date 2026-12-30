// An institution's payout accounts (T-1798, REQ-INS-012, ADR-017): where its money goes. Compliance records an account and a
// different compliance member approves it; everyone else reads. The number is shown only as the API masks it. Holder names
// and evidence references are staff text, shown as text.
import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getAdminData } from '../../../../src/data/index.ts';
import type { PayoutAccountRow } from '../../../../src/data/types.ts';
import { canApprove, canRecord, payoutDoneWords, payoutErrorWords, payoutProblem, payoutProblemWords } from '../../../../src/institutions/payout-accounts.ts';
import { currentActor } from '../../../../src/ui/actor.ts';
import { ActionNotices, ReadFailed, tryRead } from '../../../../src/ui/read-failed.tsx';
import { ownApprovalHere, OWN_APPROVAL_WORDS } from '../../../../src/ui/own-approval.ts';

const when = (at: string): string => at.slice(0, 16).replace('T', ' ');

export default async function PayoutAccountsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const actor = await currentActor();
  const data = await getAdminData();
  const read = await tryRead(async () => {
    const inst = await data.getInstitution(id, actor);
    if (!inst) notFound();
    return { inst, accounts: await data.listPayoutAccounts(id, actor) };
  });
  const one = (key: string) => (typeof sp[key] === 'string' ? sp[key] : undefined);
  const error = payoutErrorWords(one('error'));
  const done = payoutDoneWords(one('done'));
  const problems = (one('problem') ?? '').split(',').map((p) => payoutProblem(p)).filter((p) => p !== undefined);
  if (!read) return <ReadFailed title="Payout accounts" path={`/institutions/${encodeURIComponent(id)}/payout-accounts`} query={sp} error={error} done={done} problems={problems.map(payoutProblemWords)} />;
  const { inst, accounts } = read.value;
  const action = `/institutions/${encodeURIComponent(inst.id)}/payout-accounts/actions`;
  const who = (subject: string) => (subject === actor.subject ? 'you' : subject);
  const waiting = (a: PayoutAccountRow) =>
    a.recordedBy === actor.subject ? 'You recorded this one, so a different compliance member has to approve it.' : 'A compliance member other than the one who recorded it approves it.';
  return (
    <>
      <p>
        <Link href={`/institutions/${encodeURIComponent(inst.id)}`}>← {inst.name}</Link>
      </p>
      <h1>
        Payout accounts · {inst.name} <span className="tag">{inst.market}</span>
      </h1>
      <ActionNotices error={error} done={done} />

      {accounts
        .filter((a) => a.status === 'pending')
        .map((a) => (
          <div key={a.id} className="card">
            <h2>Waiting for a second approval</h2>
            <dl>
              <dt>Holder name</dt>
              <dd>
                <bdi>{a.holderName}</bdi>
              </dd>
              <dt>IBAN</dt>
              <dd>{a.ibanMasked}</dd>
              <dt>Currency</dt>
              <dd>{a.currency}</dd>
              <dt>Ownership letter</dt>
              <dd>
                <bdi>{a.evidenceRef}</bdi>
              </dd>
              <dt>Recorded</dt>
              <dd>
                {who(a.recordedBy)} · {when(a.recordedAt)}
              </dd>
            </dl>
            {canApprove(a, actor, ownApprovalHere()) ? (
              <form method="post" action={action} aria-label="Approve this account">
                <input type="hidden" name="action" value="approve" />
                <input type="hidden" name="accountId" value={a.id} />
                {a.recordedBy === actor.subject ? <p className="muted">{OWN_APPROVAL_WORDS}</p> : null}
                <p>
                  Check the holder name and the number against the ownership letter. Approving sends payouts to {a.ibanMasked}.
                </p>
                <button type="submit" className="primary">
                  Approve
                </button>
              </form>
            ) : (
              <p className="muted">{waiting(a)}</p>
            )}
          </div>
        ))}

      <h2>Accounts</h2>
      {accounts.length === 0 ? (
        <p className="muted">No account is recorded.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Status</th>
              <th>Currency</th>
              <th>IBAN</th>
              <th>Holder name</th>
              <th>Evidence</th>
              <th>Recorded</th>
              <th>Approved</th>
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => (
              <tr key={a.id}>
                <td>
                  <span className={`tag ${a.status === 'active' ? 'green' : a.status === 'pending' ? 'amber' : ''}`}>{a.status}</span>
                </td>
                <td>{a.currency}</td>
                <td>{a.ibanMasked}</td>
                <td>
                  <bdi>{a.holderName}</bdi>
                </td>
                <td>
                  <bdi>{a.evidenceRef}</bdi>
                </td>
                <td>
                  {who(a.recordedBy)} · {when(a.recordedAt)}
                </td>
                <td>{a.approvedBy ? `${who(a.approvedBy)} · ${when(a.approvedAt ?? '')}` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {canRecord(actor) ? (
        <form method="post" action={action} className="card" aria-label="Record an account">
          <h2>Record an account</h2>
          <p className="muted">A different compliance member approves it. Recording a replacement means payouts stop until it is approved.</p>
          <input type="hidden" name="action" value="record" />
          <input type="hidden" name="key" value={randomUUID()} />
          <label>
            IBAN
            <br />
            <input name="iban" required maxLength={40} autoComplete="off" spellCheck={false} aria-invalid={problems.some((p) => p.startsWith('iban'))} />
          </label>
          <label>
            Holder name, as the bank states it
            <br />
            <input name="holderName" required maxLength={70} aria-invalid={problems.some((p) => p.startsWith('holder'))} />
          </label>
          <label>
            Evidence reference (where the ownership letter is kept)
            <br />
            <input name="evidenceRef" required maxLength={500} aria-invalid={problems.some((p) => p.startsWith('evidence'))} />
          </label>
          {problems.length ? (
            <ul role="alert">
              {problems.map((p) => (
                <li key={p} className="tag red">
                  {payoutProblemWords(p)}
                </li>
              ))}
            </ul>
          ) : null}
          <button type="submit">Record account</button>
        </form>
      ) : (
        <p className="muted">Only Zuz compliance records and approves payout accounts.</p>
      )}
    </>
  );
}
