// A04 Ledger explorer (T-1809, REQ-LED-001): one id, of the kind the person chooses. A journal opens on its own page; a transfer, a
// party or an account lists its journals, newest first. The form is a GET, so an address holds ids only. It links the corrections (T-1810).
// Read only, for Zuz finance.
import { redirect } from 'next/navigation';
import { getAdminData } from '../../src/data/index.ts';
import { AdminDataError, type LedgerPage } from '../../src/data/types.ts';
import { CORRECTIONS_HREF } from '../../src/ledger/corrections.ts';
import { at, journalHref, KIND_WORDS, ledgerErrorWords, moreHref, problemWords, searchFrom, unbalanced } from '../../src/ledger/view.ts';
import { currentActor } from '../../src/ui/actor.ts';

export default async function LedgerExplorerPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const search = searchFrom({ kind: one('kind'), id: one('id') });
  if (search.state === 'journal') redirect(journalHref(search.id));
  let page: LedgerPage | undefined;
  let error: string | undefined;
  if (search.state === 'list') {
    try {
      page = await (await getAdminData()).listLedgerJournals(search.filter, one('cursor'), await currentActor());
    } catch (e) {
      if (!(e instanceof AdminDataError)) throw e;
      error = ledgerErrorWords(e.code);
    }
  }
  const problems = search.state === 'problem' ? search.problems : [];
  return (
    <>
      <h1>Ledger explorer</h1>
      <p>
        <a href={CORRECTIONS_HREF}>Ledger corrections</a>
      </p>
      <form method="get" action="/ledger" className="card" aria-label="Find journals">
        <label>
          The id is of a{' '}
          <select name="kind" required defaultValue={one('kind') ?? ''} aria-invalid={problems.includes('kind')}>
            <option value="">—</option>
            {Object.entries(KIND_WORDS).map(([value, words]) => (
              <option key={value} value={value}>
                {words}
              </option>
            ))}
          </select>
        </label>{' '}
        <label>
          Id{' '}
          <input
            name="id"
            required
            maxLength={64}
            size={38}
            defaultValue={one('id') ?? ''}
            pattern="\s*[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\s*"
            title="One whole id: 36 characters with four hyphens"
            autoComplete="off"
            aria-invalid={problems.includes('id')}
          />
        </label>{' '}
        <button className="primary" type="submit">
          Find
        </button>
      </form>
      {problems.length ? (
        <ul role="alert">
          {problems.map((p) => (
            <li key={p} className="tag red">
              {problemWords(p)}
            </li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <p className="tag red" role="alert">
          {error}
        </p>
      ) : null}
      {search.state === 'list' && page ? (
        <>
          <h2>Journals of this {search.kind}, newest first</h2>
          <table>
            <thead>
              <tr>
                <th>Written</th>
                <th>Effective</th>
                <th>Kind</th>
                <th>Journal</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((j) => (
                <tr key={j.id}>
                  <td>{at(j.createdAt)}</td>
                  <td>{at(j.effectiveAt)}</td>
                  <td>{j.kind}</td>
                  <td>
                    <a href={journalHref(j.id)}>{j.id}</a>
                  </td>
                  <td>
                    {unbalanced(j).length ? <span className="tag red">does not balance</span> : null} {j.reversesId ? <span className="tag">reverses another</span> : null}{' '}
                    {j.reversedById ? <span className="tag amber">reversed</span> : null}
                  </td>
                </tr>
              ))}
              {page.items.length === 0 ? (
                <tr>
                  <td colSpan={5} className="muted">
                    No journals for this {search.kind} id.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
          {page.nextCursor ? <a href={moreHref(search.kind, search.filter.id, page.nextCursor)}>More</a> : null}
        </>
      ) : null}
    </>
  );
}
