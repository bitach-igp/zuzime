// One ops case (T-0931, REQ-ADM-005, REQ-INS-015): what opened it, shown as text (a remitter's words included,
// never a link or markup), and what may be done: take it, resolve or dismiss it with a note, or, for a suspense
// credit, record it against an institution. That is T-0614's deposit, prefilled from the case and carrying its id,
// so no figure is retyped; a different finance member approves it, and the case resolves when it posts. The decision
// form carries the version of the case it is shown with, so it counts for these facts only (T-2001).
import { randomUUID } from 'node:crypto';
import { Fragment } from 'react';
import { notFound } from 'next/navigation';
import { canReadOrders, orderHref, settledOnOrder } from '../../../src/addons/view.ts';
import { getAdminData } from '../../../src/data/index.ts';
import { money$ } from '../../../src/institutions/view.ts';
import { actionsFor, caseLink, depositPrefill, knownFill, doneWords, errorWords, hintOf, KIND_WORDS, noDecisionWords, NOTE_MAX, reasonWords, STATUS_WORDS } from '../../../src/ops/view.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { NOTE_FIELD_ID } from '../../../src/ops/note-field.ts';
import { ConversionEnd } from './ConversionEnd.tsx';
import { KeepNote } from './KeepNote.tsx';

/** A payload value as text: strings as they are, anything else as JSON. */
const asText = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

export default async function OpsCasePage({ params, searchParams }: { params: Promise<{ caseId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { caseId } = await params;
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const actor = await currentActor();
  const data = await getAdminData();
  const c = await data.getOpsCase(caseId);
  if (!c) notFound();
  // T-1841: while an eSIM order's outcome is unknown the API takes no decision on the case: it is settled on the order (T-1840).
  const onOrder = canReadOrders(actor) ? await settledOnOrder(c, (id) => data.getAddonOrder(id, actor)) : undefined;
  const offered = actionsFor(c, actor);
  const can = onOrder ? { ...offered, resolve: false, dismiss: false } : offered;
  const prefill = depositPrefill(c);
  const link = caseLink(c);
  const institutions = can.record ? await data.listInstitutions() : [];
  // T-1970: the one case from which finance ends a conversion.
  const returned = c.kind === 'fx_conversion_unclear' && c.payload['reason'] === 'reserve_returned' && actor.roles.includes('finance');
  const transferId = returned && typeof c.payload['transferId'] === 'string' ? c.payload['transferId'] : undefined;
  const ends = transferId ? await data.listFxConversionEnds(transferId, actor) : [];
  const action = `/ops/${encodeURIComponent(c.id)}/actions`;
  const error = errorWords(one('error'), c);
  const done = doneWords(one('done'));
  return (
    <>
      <p>
        <a href="/ops">← Ops queue</a>
      </p>
      <h1>
        {KIND_WORDS[c.kind].label} <span className={`tag ${c.severity}`}>{c.severity}</span> <span className="tag">{STATUS_WORDS[c.status]}</span>
      </h1>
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
      <p className="muted">{hintOf(c)}</p>
      {link ? (
        <p>
          <a href={link.href}>{link.words}</a>
        </p>
      ) : null}
      <div className="grid">
        <div className="card">
          <h2>{c.summary}</h2>
          {reasonWords(c.payload['reason']) ? <p>{reasonWords(c.payload['reason'])}</p> : null}
          <dl>
            <dt>Opened</dt>
            <dd>{c.openedAt.slice(0, 16).replace('T', ' ')}</dd>
            <dt>Assigned to</dt>
            <dd>{c.assignedTo ?? <span className="muted">nobody</span>}</dd>
            {c.decidedAt ? (
              <>
                <dt>Decided</dt>
                <dd>
                  {c.decidedAt.slice(0, 16).replace('T', ' ')} by {c.decidedBy ?? '—'}
                </dd>
                <dt>Note</dt>
                <dd>{c.note ?? '—'}</dd>
              </>
            ) : null}
          </dl>
        </div>
        <div className="card">
          <h2>What opened it</h2>
          {/* As the job wrote it; a remitter's text is data, rendered as text. */}
          <dl data-testid="case-payload">
            {Object.entries(c.payload).map(([k, v]) => (
              <Fragment key={k}>
                <dt>{k}</dt>
                <dd>{asText(v)}</dd>
              </Fragment>
            ))}
          </dl>
        </div>
      </div>

      {can.assign ? (
        <form method="post" action={action} className="card">
          <input type="hidden" name="action" value="assign" />
          <button type="submit">Assign to me</button>
        </form>
      ) : null}

      {can.record && prefill ? (
        <form method="post" action={action} className="card" aria-label="Record against an institution">
          <h2>Record against an institution</h2>
          <input type="hidden" name="action" value="record" />
          <input type="hidden" name="key" value={randomUUID()} />
          <dl>
            <dt>Amount</dt>
            <dd>{money$(prefill.amount)}</dd>
            <dt>Rail · reference</dt>
            <dd>
              {prefill.rail} · {prefill.bankReference}
            </dd>
            <dt>Value date</dt>
            <dd>{prefill.valueDate}</dd>
            {prefill.remitterReference ? (
              <>
                <dt>The remitter wrote</dt>
                <dd>
                  <q>{prefill.remitterReference}</q>
                </dd>
              </>
            ) : null}
          </dl>
          <p>
            <label>
              Institution
              <br />
              <select name="institutionId" defaultValue={prefill.institutionId ?? ''} required>
                <option value="" disabled>
                  Choose the institution the money belongs to
                </option>
                {institutions.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name} ({i.market})
                  </option>
                ))}
              </select>
            </label>
          </p>
          <p>
            <label>
              Note (optional)
              <br />
              <input name="note" maxLength={NOTE_MAX} placeholder="How you know whose it is" />
            </label>
          </p>
          <p>
            <button type="submit" className="primary">
              Record deposit
            </button>{' '}
            <span className="muted">Nothing moves until a different finance member approves it; then this case resolves.</span>
          </p>
        </form>
      ) : null}

      {/* A case closed by hand keeps the form until the conversion has ended: asking opens the case again. */}
      {transferId ? <ConversionEnd action={action} transferId={transferId} open={c.status === 'open' || c.status === 'investigating' || !ends.some((e) => e.ended)} ends={ends} actor={actor} fill={knownFill(c.payload['vendorFill'])} /> : null}

      {onOrder ? (
        <p>
          <a href={orderHref(onOrder.orderId)}>Open the order</a>.{' '}
          {onOrder.unread ? 'The order could not be read, so no decision is offered here. Reload before acting.' : 'Its outcome is unknown: two finance members settle it there, and this case closes with it.'}
        </p>
      ) : null}
      <KeepNote caseId={c.id} subject={actor.subject} />
      {can.resolve || can.dismiss ? (
        <form method="post" action={action} className="card" aria-label="Decide">
          <h2>Decide</h2>
          <input type="hidden" name="action" value="decide" />
          <input type="hidden" name="version" value={c.version} autoComplete="off" />
          <label>
            Note
            <br />
            <input id={NOTE_FIELD_ID} name="note" maxLength={NOTE_MAX} required placeholder={c.kind === 'suspense' ? 'e.g. Returned to the sender on 2 Nov' : 'What you found and did'} />
          </label>{' '}
          {can.resolve ? (
            <button type="submit" name="decision" value="resolved" className="primary">
              Resolve
            </button>
          ) : null}{' '}
          {can.dismiss ? (
            <button type="submit" name="decision" value="dismissed">
              Dismiss
            </button>
          ) : null}
        </form>
      ) : !onOrder && (c.status === 'open' || c.status === 'investigating') ? (
        <p className="muted">{noDecisionWords(c, actor)}</p>
      ) : null}
    </>
  );
}
