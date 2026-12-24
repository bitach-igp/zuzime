// A16 Webhooks (T-1829, REQ-NOT-002): every institution's outbound webhook messages, newest first, filtered by institution and
// event type, with one line per endpoint and a Replay on each active one. For Zuz admins. While outbound webhooks are off the
// page says so and shows nothing else. Names and addresses are the institution's text, shown as text; no payload is shown.
import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { getAdminData } from '../../src/data/index.ts';
import { AdminDataError, WEBHOOK_EVENT_TYPES, type WebhookDeliveryPage } from '../../src/data/types.ts';
import { currentActor } from '../../src/ui/actor.ts';
import { at, canReplay, cursorFrom, DONE_WORDS, errorWords, filterFrom, listQuery, problemWords, summaryOf } from '../../src/webhooks/view.ts';

export default async function WebhooksPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const filter = filterFrom({ institutionId: one('institutionId'), eventType: one('eventType') });
  const cursor = cursorFrom(one('cursor'));
  const actor = await currentActor();
  const data = await getAdminData();
  let page: WebhookDeliveryPage | undefined;
  let failed: AdminDataError | undefined;
  try {
    page = await data.listWebhookDeliveries(filter, cursor, actor);
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    failed = e;
  }
  // An ended session falls through: the words of a replay just made stay on the page.
  if (failed?.field === 'off' || (failed?.code === 'FORBIDDEN' && failed.field !== 'session')) {
    return (
      <>
        <h1>Webhooks</h1>
        <p className="tag" role="status">
          {failed.code === 'FORBIDDEN' ? 'Only Zuz admins see webhook deliveries.' : 'Outbound webhooks are switched off.'}
        </p>
      </>
    );
  }
  // Only the filter's names: without them the list and the outcome of a replay are still shown.
  const institutions = page ? await data.listInstitutions().catch(() => []) : [];
  const done = one('done');
  const error = errorWords(one('error')) ?? problemWords(one('problem'));
  return (
    <>
      <h1>Webhooks</h1>
      <p className="muted">Replay sends the same message to one endpoint again, with the same webhook-id: the receiver may ignore one it has already had.</p>
      {error ? (
        <p className="tag red" role="alert">
          {error}
        </p>
      ) : null}
      {done && Object.hasOwn(DONE_WORDS, done) ? (
        <p className={`tag ${done === 'delivered' ? 'green' : 'amber'}`} role="status">
          {DONE_WORDS[done]}
        </p>
      ) : null}

      {failed?.field === 'session' ? (
        <p className="tag red" role="alert">
          Your session has ended. Sign in again.
        </p>
      ) : !page ? (
        <p className="tag red" role="alert">
          The deliveries could not be read. <Link href="/webhooks">Start from the newest</Link>
        </p>
      ) : (
        <>
          <form method="get" action="/webhooks" className="card" aria-label="Filter the deliveries">
            <label>
              Institution{' '}
              <select name="institutionId" defaultValue={filter.institutionId ?? ''}>
                <option value="">Every institution</option>
                {filter.institutionId && !institutions.some((i) => i.id === filter.institutionId) ? <option value={filter.institutionId}>{filter.institutionId}</option> : null}
                {institutions.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                  </option>
                ))}
              </select>
            </label>{' '}
            <label>
              Event type{' '}
              <select name="eventType" defaultValue={filter.eventType ?? ''}>
                <option value="">Every event type</option>
                {WEBHOOK_EVENT_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>{' '}
            <button type="submit">Filter</button>
          </form>
          {page.items.length === 0 ? <p className="muted">No messages match.</p> : null}
          {page.items.map((d) => (
            <section key={d.messageId} className="card" aria-label={`${d.eventType} ${at(d.sentAt)}`}>
              <h2>
                <Link href={`/institutions/${encodeURIComponent(d.institutionId)}`}>
                  <bdi>{d.institutionName}</bdi>
                </Link>{' '}
                · {d.eventType}
              </h2>
              <p className="muted">
                {at(d.sentAt)} · {d.messageId}
              </p>
              {d.endpoints.length === 0 ? <p className="muted">No attempt yet.</p> : null}
              <ul>
                {d.endpoints.map((e) => {
                  const s = summaryOf(e.attempts);
                  return (
                    <li key={e.endpointId}>
                      <bdi>{e.url ?? 'Address not on record'}</bdi> · {s.status} · {s.response} · {s.attempts}
                      {e.active ? null : <span className="muted"> · not active</span>}{' '}
                      {canReplay(e, actor) ? (
                        <form method="post" action="/webhooks/actions" className="inline">
                          <input type="hidden" name="action" value="replay" />
                          <input type="hidden" name="messageId" value={d.messageId} />
                          <input type="hidden" name="endpointId" value={e.endpointId} />
                          <input type="hidden" name="key" value={randomUUID()} />
                          {/* The list the person is on, so the answer comes back to it. */}
                          <input type="hidden" name="institutionId" value={filter.institutionId ?? ''} />
                          <input type="hidden" name="eventType" value={filter.eventType ?? ''} />
                          <input type="hidden" name="cursor" value={cursor ?? ''} />
                          <button type="submit" aria-label={`Replay to ${e.url ?? e.endpointId}`}>
                            Replay
                          </button>
                        </form>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {page.nextCursor ? <Link href={`/webhooks?${listQuery(filter, page.nextCursor)}`}>More</Link> : null}
        </>
      )}
    </>
  );
}
