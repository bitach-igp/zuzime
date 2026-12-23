// One ledger journal (T-1809, REQ-LED-001): its kind, times and links, each posting with its account's owner and signed amount, and the
// sum per currency, which is zero in every journal; one that is not shows a red line. The kind and the account types are shown as text.
// Finance proposes the reversal of a journal here, unless it is already reversed (T-1810). For Zuz finance.
import { randomUUID } from 'node:crypto';
import { isUuidShape } from '@zuz/domain';
import { notFound } from 'next/navigation';
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError, type LedgerJournal } from '../../../src/data/types.ts';
import { canPropose, CORRECTIONS_ACTION, CORRECTIONS_HREF, REASON_MAX } from '../../../src/ledger/corrections.ts';
import { at, journalHref, ledgerErrorWords, listHref, ownerOf, signed, sumsOf, unbalanced, type Owner } from '../../../src/ledger/view.ts';
import { currentActor } from '../../../src/ui/actor.ts';

function OwnerCell({ owner }: { owner: Owner }) {
  if (owner.kind === 'club') return <>The club</>;
  const member = `/customers/${encodeURIComponent(owner.id)}`;
  const institution = `/institutions/${encodeURIComponent(owner.id)}`;
  if (owner.kind === 'member') return <a href={member}>{owner.id}</a>;
  if (owner.kind === 'institution') return <a href={institution}>{owner.id}</a>;
  return (
    <>
      {owner.id}{' '}
      <span className="muted">
        · open as a <a href={member}>member</a> or an <a href={institution}>institution</a>
      </span>
    </>
  );
}

export default async function JournalPage({ params }: { params: Promise<{ journalId: string }> }) {
  const { journalId } = await params;
  if (!isUuidShape(journalId)) notFound();
  const actor = await currentActor();
  let j: LedgerJournal;
  try {
    j = await (await getAdminData()).getLedgerJournal(journalId, actor);
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    if (e.code === 'NOT_FOUND') notFound();
    return (
      <>
        <h1>Journal</h1>
        <p className="tag red" role="alert">
          {ledgerErrorWords(e.code)}
        </p>
      </>
    );
  }
  const off = unbalanced(j);
  return (
    <>
      <p>
        <a href="/ledger">← Ledger explorer</a>
      </p>
      <h1>Journal</h1>
      {off.length ? (
        <p className="tag red" role="alert">
          {`Journal ${j.id} does not sum to zero: ${off.map((m) => `${m.currency} is off by ${signed(m)}`).join(', ')}. This is a fault: report it.`}
        </p>
      ) : null}
      <div className="card">
        <dl>
          <dt>Id</dt>
          <dd>
            <code>{j.id}</code>
          </dd>
          <dt>Kind</dt>
          <dd>{j.kind}</dd>
          <dt>Effective</dt>
          <dd>{at(j.effectiveAt)}</dd>
          <dt>Written</dt>
          <dd>{at(j.createdAt)}</dd>
          <dt>Transfer</dt>
          <dd>{j.transferId ? <a href={listHref('transfer', j.transferId)}>{j.transferId}</a> : '—'}</dd>
          <dt>Reverses</dt>
          <dd>{j.reversesId ? <a href={journalHref(j.reversesId)}>{j.reversesId}</a> : '—'}</dd>
          <dt>Reversed by</dt>
          <dd>{j.reversedById ? <a href={journalHref(j.reversedById)}>{j.reversedById}</a> : '—'}</dd>
        </dl>
      </div>
      <h2>Postings</h2>
      <p className="muted">Plus is a debit and minus is a credit, so money added to a member’s wallet shows as minus.</p>
      <table>
        <thead>
          <tr>
            <th>Account type</th>
            <th>Account</th>
            <th>Owner</th>
            <th>Currency</th>
            <th>Amount</th>
          </tr>
        </thead>
        <tbody>
          {j.postings.map((p, i) => (
            <tr key={i}>
              <td>{p.accountType.replaceAll('_', ' ')}</td>
              <td>
                <a href={listHref('account', p.accountId)}>{p.accountId}</a>
              </td>
              <td>
                <OwnerCell owner={ownerOf(p)} />
              </td>
              <td>{p.amount.currency}</td>
              <td>{signed(p.amount)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          {sumsOf(j).map((m) => (
            <tr key={m.currency}>
              <th colSpan={3} scope="row">
                Sum
              </th>
              <td>{m.currency}</td>
              <td>{signed(m)}</td>
            </tr>
          ))}
        </tfoot>
      </table>
      {canPropose(j, actor) ? (
        <form method="post" action={CORRECTIONS_ACTION} className="card" aria-label="Propose a reversal">
          <h2>Propose a reversal</h2>
          <p className="muted">
            Two other finance people approve it, and then one new journal is posted that cancels every amount above. This journal stays as it is. <a href={CORRECTIONS_HREF}>Look at the list of corrections</a> first: one may already be waiting for it.
          </p>
          <input type="hidden" name="action" value="propose" />
          <input type="hidden" name="journalId" value={j.id} />
          <input type="hidden" name="key" value={randomUUID()} />
          <label>
            Reason
            <br />
            <input name="reason" dir="auto" size={60} maxLength={REASON_MAX} required />
          </label>{' '}
          <button type="submit" className="primary">
            Propose a reversal
          </button>
        </form>
      ) : null}
    </>
  );
}
