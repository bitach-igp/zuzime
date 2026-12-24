// A17 Assistant clients (T-1875, REQ-AGT-003, REQ-ADM-001): every registered assistant client, and for compliance and admin a
// Block or an Unblock with a reason and a confirm tick. A client's name and URL are its own words: shown as text, never a link,
// an image or markup. The page writes nothing to the audit chain: the API audits each change.
import { randomUUID } from 'node:crypto';
import { getAdminData } from '../../src/data/index.ts';
import { doneWords, EMPTY_WORDS, errorWords, loadAssistants, problemWords, REASON_MAX, type AssistantView } from '../../src/assistants/view.ts';
import { currentActor } from '../../src/ui/actor.ts';

function Client({ c }: { c: AssistantView }) {
  return (
    <section className="card">
      <h2>
        <bdi>{c.name}</bdi> <span className={`tag ${c.blocked ? 'red' : 'green'}`}>{c.status}</span>
      </h2>
      <p className="muted">
        <bdi>{c.clientId}</bdi>
      </p>
      <p>
        {c.grants} · Last used: {c.lastUsed} · {c.calls} · {c.rateLimited}
      </p>
      {c.blockedReason ? (
        <p>
          Block reason: <bdi>{c.blockedReason}</bdi>
        </p>
      ) : null}
      {c.form ? (
        <form method="post" action="/assistants/actions" aria-label={`${c.form.button} ${c.name}`}>
          {/* Not named `action`: a control of that name would shadow the form's own `action`, which the step-up prompt reads. */}
          <input type="hidden" name="decision" value={c.form.action} />
          <input type="hidden" name="clientId" value={c.clientId} />
          <input type="hidden" name="key" value={randomUUID()} />
          <p>{c.form.warning}</p>
          <input name="reason" placeholder="Why" maxLength={REASON_MAX} required aria-label={`Reason to ${c.form.action} ${c.name}`} />{' '}
          <label>
            <input type="checkbox" name="confirm" value="yes" required /> {c.form.confirm}
          </label>{' '}
          <button type="submit" {...(c.form.action === 'block' ? { className: 'danger' } : {})}>
            {c.form.button}
          </button>
        </form>
      ) : null}
    </section>
  );
}

export default async function AssistantsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const actor = await currentActor();
  const loaded = await loadAssistants(await getAdminData(), actor);
  const error = errorWords(one('error')) ?? problemWords(one('problem'));
  const done = doneWords(one('done'));
  return (
    <>
      <h1>Assistant clients</h1>
      <p className="muted">The assistants members can connect. Each name and address is the client’s own words.</p>
      {error ? (
        <p className="tag red" role="alert">
          {error}
        </p>
      ) : null}
      {done ? (
        <p className="tag green" role="status">
          {done}
        </p>
      ) : null}
      {loaded.kind === 'failed' ? (
        <p className="tag red" role="alert">
          {loaded.copy}
        </p>
      ) : loaded.clients.length === 0 ? (
        <p className="muted">{EMPTY_WORDS}</p>
      ) : (
        loaded.clients.map((c) => <Client key={c.clientId} c={c} />)
      )}
    </>
  );
}
