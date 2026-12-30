// Ledger corrections (T-1810, REQ-LED-001, REQ-ADM-002): every correction, newest first, with its journal, its approvals and the reversing
// journal once that is posted. Another finance person approves, the proposer may withdraw, and one that is approved and not posted is
// marked so, with a button that sends the approval again. Zuz finance only. Reasons are staff text, shown as text.
import { isUuidShape } from '@zuz/domain';
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError, type AdminActor, type LedgerCorrectionPage, type LedgerCorrectionRow } from '../../../src/data/types.ts';
import { approvalsWords, canApprove, canPost, canReject, correctionDoneWords, correctionErrorWords, CORRECTIONS_ACTION, correctionsHref, FILTERS, isOpen, isProposer, isUnposted, listErrorWords, neededWords, REASON_MAX, stateWords, statusFrom } from '../../../src/ledger/corrections.ts';
import { at, journalHref } from '../../../src/ledger/view.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { ownApprovalHere, OWN_APPROVAL_WORDS } from '../../../src/ui/own-approval.ts';

function Actions({ c, actor, now }: { c: LedgerCorrectionRow; actor: AdminActor; now: Date }) {
  const own = isProposer(c, actor);
  const post = canPost(c, actor, ownApprovalHere());
  const approve = canApprove(c, actor, now, ownApprovalHere());
  return (
    <>
      {isUnposted(c) ? (
        <p>
          No reversing journal has been posted. The ledger refuses one, for example, while the journal’s transfer has not ended or while a later journal has to be corrected first. If the journal shows “Reversed by”, another one reversed it and this correction will not post.
          {own && !post ? ' You proposed it, so another finance person posts it.' : ' Try again to see what the ledger answers now.'}
        </p>
      ) : null}
      {own && isOpen(c, now) ? <p className="muted">{approve ? OWN_APPROVAL_WORDS : 'You proposed it, so other finance people approve it.'}</p> : null}
      {approve || post ? (
        <form method="post" action={CORRECTIONS_ACTION} aria-label={post ? 'Post this correction' : 'Approve this correction'}>
          <input type="hidden" name="action" value="approve" />
          <input type="hidden" name="id" value={c.id} />
          {approve ? <p>{neededWords(c, own)}</p> : null}
          <button type="submit" className="primary">
            {post ? 'Try again to post it' : 'Approve'}
          </button>
        </form>
      ) : null}
      {canReject(c, actor, now) ? (
        <form method="post" action={CORRECTIONS_ACTION} aria-label={own ? 'Withdraw this correction' : 'Turn this correction down'}>
          <input type="hidden" name="action" value="reject" />
          <input type="hidden" name="id" value={c.id} />
          <label>
            Reason
            <br />
            <input name="reason" dir="auto" maxLength={REASON_MAX} required />
          </label>{' '}
          <button type="submit">{own ? 'Withdraw' : 'Turn down'}</button>
        </form>
      ) : null}
    </>
  );
}

export default async function LedgerCorrectionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const status = statusFrom(one('status'));
  const cursor = one('cursor');
  const actor = await currentActor();
  const now = new Date();
  const error = correctionErrorWords(one('error'));
  // The journal whose form had already proposed: its page has a new form.
  const journal = one('journal');
  const settled = one('error') === 'PROPOSE_SETTLED' && journal !== undefined && isUuidShape(journal) ? journal : undefined;
  const done = correctionDoneWords(one('done'));
  let page: LedgerCorrectionPage | undefined;
  let unread: string | undefined;
  try {
    page = await (await getAdminData()).listLedgerCorrections({ ...(status ? { status } : {}), ...(cursor ? { cursor } : {}) }, actor);
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    unread = listErrorWords(e.code);
  }
  return (
    <>
      <p>
        <a href="/ledger">← Ledger explorer</a>
      </p>
      <h1>Ledger corrections</h1>
      {error ? (
        <p className="tag red" role="alert">
          {error}
          {settled ? (
            <>
              {' '}
              <a href={journalHref(settled)}>Open the journal</a>
            </>
          ) : null}
        </p>
      ) : null}
      {done ? (
        <p className="tag green" role="status">
          {done}
        </p>
      ) : null}
      <p className="muted">
        A correction posts one new reversing journal, which cancels every amount of the journal it names. No journal is ever edited or removed. One finance person proposes it on the journal’s page and others approve it; the last approval needed posts it.
      </p>
      <p>
        {FILTERS.map((f) => (
          <span key={f.words}>{f.status === status ? <strong>{f.words}</strong> : <a href={correctionsHref(f.status)}>{f.words}</a>} </span>
        ))}
      </p>
      {unread ? (
        <p className="tag red" role="alert">
          {unread}
        </p>
      ) : null}
      {page ? (
        <>
          <table>
            <thead>
              <tr>
                <th>State</th>
                <th>Journal</th>
                <th>Reason</th>
                <th>Proposed by</th>
                <th>Approvals</th>
                <th>Expires</th>
                <th>Reversing journal</th>
                <th>Decide</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((c) => {
                const state = stateWords(c, now);
                return (
                  <tr key={c.id}>
                    <td>
                      <span className={`tag ${state.tone}`}>{state.words}</span>
                    </td>
                    <td>
                      <a href={journalHref(c.journalId)}>{c.journalId}</a>
                    </td>
                    <td>
                      <bdi>{c.reason}</bdi>
                    </td>
                    <td>{isProposer(c, actor) ? `you (${c.requestedBy})` : c.requestedBy}</td>
                    <td>{approvalsWords(c)}</td>
                    <td>{c.status === 'approved' ? '—' : at(c.expiresAt)}</td>
                    <td>
                      {c.reversal ? (
                        <>
                          <a href={journalHref(c.reversal.journalId)}>{c.reversal.journalId}</a> <span className="muted">{at(c.reversal.effectiveAt)}</span>
                        </>
                      ) : (
                        '—'
                      )}
                      {/* T-1970: a conversion's settlement is reversed and its reserve is still out. */}
                      {c.reserveToCorrect ? (
                        <p>
                          <strong>Correct the reserve next:</strong> <a href={journalHref(c.reserveToCorrect)}>{c.reserveToCorrect}</a>
                        </p>
                      ) : null}
                    </td>
                    <td>
                      <Actions c={c} actor={actor} now={now} />
                    </td>
                  </tr>
                );
              })}
              {page.items.length === 0 ? (
                <tr>
                  <td colSpan={8} className="muted">
                    No corrections{status ? ' in this state' : ' yet'}.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
          {page.nextCursor ? <a href={correctionsHref(status, page.nextCursor)}>More</a> : null}
        </>
      ) : null}
    </>
  );
}
