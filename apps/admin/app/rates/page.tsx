// A15 Club FX rates (T-1804, REQ-ADM-003, REQ-FX-003, REQ-FX-004): the USD/ILS rate in force, every open proposal and the newest 50
// versions, with who proposed each and why. Zuz finance proposes a manual rate; a different finance member approves or rejects it,
// and its proposer can withdraw it, each with a reason to end it. Every mid is shown as the API wrote it. Other staff read and change nothing.
import { unstable_rethrow } from 'next/navigation';
import { getAdminData } from '../../src/data/index.ts';
import type { FxRates } from '../../src/data/types.ts';
import { canApprove, canReject, differenceWords, DONE_WORDS, errorWords, isFinance, rateProblemWords, rejectWord } from '../../src/rates/view.ts';
import { currentActor } from '../../src/ui/actor.ts';
import { ReadFailedLine } from '../../src/ui/read-failed.tsx';
import { ownApprovalHere, OWN_APPROVAL_WORDS } from '../../src/ui/own-approval.ts';

const at = (iso: string) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

export default async function RatesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const actor = await currentActor();
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  let rates: FxRates | undefined;
  try {
    rates = await (await getAdminData()).listFxRates();
  } catch (e) {
    // Next's own redirect and not-found pass through.
    unstable_rethrow(e);
  }
  const error = errorWords(one('error'));
  const done = one('done');
  const problems = (one('problem') ?? '').split(',').map(rateProblemWords).filter((p) => p !== undefined);
  const current = rates?.current;
  return (
    <>
      <h1>Club FX rates</h1>
      <p className="muted">USD/ILS: shekels for one dollar. A manual rate takes two Zuz finance members and holds for at most 24 hours from its approval.</p>
      {error ? (
        <p className="tag red" role="alert">
          {error}
        </p>
      ) : null}
      {done && Object.hasOwn(DONE_WORDS, done) ? (
        <p className="tag green" role="status">
          {DONE_WORDS[done]}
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

      {!rates ? (
        <ReadFailedLine path="/rates" query={sp} />
      ) : (
        <>
          <h2>In force</h2>
          {current ? (
            <p data-testid="rate-in-force">
              <strong>{current.mid}</strong> · version {current.version} · {current.source}
              {current.validFrom ? ` · from ${at(current.validFrom)}` : ''}
              {current.validUntil ? ` · until ${at(current.validUntil)}` : ''}
            </p>
          ) : (
            <p className="tag amber" data-testid="rate-in-force">
              No valid rate: quotes are refused.
            </p>
          )}

          <h2>Rates</h2>
          <p className="muted">Every open proposal is listed first, then the newest 50 rates.</p>
          {rates.items.length === 0 ? <p className="muted">No rates yet.</p> : null}
          <table>
            <thead>
              <tr>
                <th>Version</th>
                <th>Rate</th>
                <th>Source</th>
                <th>Status</th>
                <th>Proposed by · why</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {rates.items.map((r) => (
                <tr key={r.id}>
                  <td>v{r.version}</td>
                  <td>
                    {r.mid}
                    {r.status === 'proposed' ? (
                      <>
                        <br />
                        <span className="muted">{differenceWords(r.mid, current?.mid)}</span>
                      </>
                    ) : null}
                  </td>
                  <td>{r.source}</td>
                  <td>
                    {/* The API says which rate is in force: an active one that is not it has passed its validity. */}
                    {r.status === 'active' && r.id !== current?.id ? (
                      <span className="tag">expired</span>
                    ) : (
                      <span className={`tag ${r.status === 'active' ? 'green' : r.status === 'rejected' ? 'red' : r.status === 'proposed' ? 'amber' : ''}`}>{r.status}</span>
                    )}
                  </td>
                  {/* Staff text: shown as text. */}
                  <td>
                    {r.proposedBy}
                    {r.reason ? <span className="muted"> · {r.reason}</span> : null}
                    <span className="muted"> · {at(r.createdAt)}</span>
                  </td>
                  <td>
                    {canApprove(r, actor, ownApprovalHere()) ? (
                      <form method="post" action="/rates/actions" className="inline">
                        <input type="hidden" name="action" value="approve" />
                        <input type="hidden" name="rateId" value={r.id} />
                        <button type="submit" className="primary">
                          {`Approve ${r.mid}`}
                        </button>
                        {r.proposedBy === actor.subject ? <span className="muted"> {OWN_APPROVAL_WORDS} </span> : null}
                      </form>
                    ) : r.status === 'proposed' && r.proposedBy === actor.subject ? (
                      <span className="muted">Yours: a different finance member approves it. </span>
                    ) : null}
                    {canReject(r, actor) ? (
                      <form method="post" action="/rates/actions" className="inline">
                        <input type="hidden" name="action" value="reject" />
                        <input type="hidden" name="rateId" value={r.id} />
                        <input name="reason" placeholder="Why" maxLength={500} required aria-label={`Reason to ${rejectWord(r, actor).toLowerCase()} ${r.mid}`} /> <button type="submit">{rejectWord(r, actor)}</button>
                      </form>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2>Propose a manual rate</h2>
          {isFinance(actor) ? (
            <form method="post" action="/rates/actions" className="card" aria-label="Propose a manual rate">
              <input type="hidden" name="action" value="propose" />
              <div className="grid">
                <label>
                  Shekels for one dollar
                  <br />
                  <input name="mid" maxLength={13} inputMode="decimal" placeholder="3.7125" required />
                </label>
                <label>
                  Why
                  <br />
                  <input name="reason" maxLength={500} required />
                </label>
              </div>
              <p>
                <button type="submit" className="primary">
                  Propose rate
                </button>{' '}
                <span className="muted">The list shows how far it is from the rate in force before anyone approves it.</span>
              </p>
            </form>
          ) : (
            <p className="muted">Only Zuz finance proposes or decides rates.</p>
          )}
        </>
      )}
    </>
  );
}
