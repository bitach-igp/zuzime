// What an assistant did under one grant of one customer (T-1879, REQ-AGT-008, REQ-AGT-009): time, tool and outcome, newest first,
// a page at a time. Read only. The client's name is its own words: shown as text, never a link, an image or markup.
import { notFound } from 'next/navigation';
import { EMPTY_WORDS, loadGrantActivity } from '../../../../../src/customers/grant-activity.ts';
import { getAdminData } from '../../../../../src/data/index.ts';

export default async function GrantActivityPage({ params, searchParams }: { params: Promise<{ id: string; grantId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id, grantId } = await params;
  const { cursor } = await searchParams;
  const loaded = await loadGrantActivity(await getAdminData(), id, grantId, typeof cursor === 'string' ? cursor : undefined);
  if (loaded.kind === 'notfound') notFound();
  return (
    <>
      <p>
        <a href={`/customers/${encodeURIComponent(id)}`}>← Back to the customer</a>
      </p>
      <h1>Assistant activity</h1>
      {loaded.grant ? (
        <p>
          <bdi>{loaded.grant.clientName}</bdi> <span className="tag">{loaded.grant.state}</span>{' '}
          <span className="muted">
            · <bdi>{loaded.grant.can.join(', ')}</bdi>
          </span>
        </p>
      ) : null}
      {loaded.kind !== 'ok' ? (
        <p className="tag red" role="alert">
          {loaded.copy}
        </p>
      ) : loaded.rows.length === 0 ? (
        <p className="muted">{EMPTY_WORDS}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Time (UTC)</th>
              <th>Tool</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {loaded.rows.map((r, i) => (
              <tr key={i}>
                <td>{r.at}</td>
                <td>{r.tool}</td>
                <td>{r.outcome}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {loaded.kind === 'ok' && loaded.next ? (
        <p>
          <a href={loaded.next}>Next</a>
        </p>
      ) : null}
    </>
  );
}
