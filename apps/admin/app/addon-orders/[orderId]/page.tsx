// One add-on order (T-1841, REQ-MKT-001, REQ-ADM-005): its money, history and links, and for an eSIM order with no known outcome
// the two-person settlement of T-1840: finance proposes what the vendor's own list shows, and a different finance member approves
// or rejects the proposal shown, named by its id. Notes are staff text, shown as text. No form is ever filled in from an answer.
import { randomUUID } from 'node:crypto';
import { Fragment, type ReactNode } from 'react';
import { notFound } from 'next/navigation';
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError, type AddonOrderDetail } from '../../../src/data/types.ts';
import { actionsHref, ADDON_ORDERS_HREF, doneWords, errorWords, listErrorWords, NOTE_MAX, orderModel, type Fact, type FieldName } from '../../../src/addons/view.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { ownApprovalHere } from '../../../src/ui/own-approval.ts';

// Written out one by one, each with its own length limit. The activation code is a password field and no field has a value.
const INPUTS: Record<FieldName, ReactNode> = {
  vendorOrderId: (
    <label>
      The vendor’s order id
      <br />
      <input name="vendorOrderId" maxLength={128} required autoComplete="off" />
    </label>
  ),
  iccid: (
    <label>
      ICCID
      <br />
      <input name="iccid" inputMode="numeric" maxLength={22} required autoComplete="off" />
    </label>
  ),
  lpa: (
    <label>
      Activation code (LPA:1$server$matching-id)
      <br />
      <input name="lpa" type="password" maxLength={700} required autoComplete="off" />
    </label>
  ),
  note: (
    <label>
      What you checked (no ICCID and no activation code)
      <br />
      {/* Under the API's 500: with the other fields of its form at their longest, the request stays under 8 KB (infra-contract.test.ts). */}
      <input name="note" dir="auto" maxLength={450} required autoComplete="off" />
    </label>
  ),
};

function Facts({ facts }: { facts: Fact[] }) {
  return (
    <dl>
      {facts.map((f) => (
        <Fragment key={f.label}>
          <dt>{f.label}</dt>
          <dd>{f.href ? <a href={f.href}>{f.value}</a> : <bdi>{f.value}</bdi>}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

export default async function AddonOrderPage({ params, searchParams }: { params: Promise<{ orderId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { orderId } = await params;
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const actor = await currentActor();
  let order: AddonOrderDetail | undefined;
  let unread: string | undefined;
  try {
    order = await (await getAdminData()).getAddonOrder(orderId, actor);
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    unread = e.code === 'FORBIDDEN' ? listErrorWords(e.code) : 'This order could not be read. Reload before doing anything else.';
  }
  if (!order && !unread) notFound();
  const error = errorWords(one('error'));
  const done = doneWords(one('done'));
  const model = order ? orderModel(order, actor, new Date(), ownApprovalHere()) : undefined;
  const action = actionsHref(orderId);
  const hidden = (name: 'propose' | 'approve' | 'reject', market: string) => (
    <>
      <input type="hidden" name="action" value={name} />
      <input type="hidden" name="market" value={market} />
      <input type="hidden" name="key" value={randomUUID()} />
    </>
  );
  return (
    <>
      <p>
        <a href={ADDON_ORDERS_HREF}>← Add-on orders</a>
      </p>
      <h1>Add-on order</h1>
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
      {unread ? (
        <p className="tag red" role="alert">
          {unread}
        </p>
      ) : null}
      {order && model ? (
        <>
          <div className="grid">
            <div className="card">
              <Facts facts={model.facts} />
            </div>
            <div className="card">
              <h2>History</h2>
              <ol>
                {model.events.map((e, i) => (
                  <li key={i}>
                    {e.at} · {e.words}
                    {e.reason ? <span className="muted"> · {e.reason}</span> : null}
                  </li>
                ))}
              </ol>
            </div>
          </div>
          {model.settling ? <p className="muted">{model.settling}</p> : null}
          {model.proposal ? (
            <div className="card">
              <h2>Proposal waiting for a second finance member</h2>
              <Facts facts={model.proposal.facts} />
              <p>{model.proposal.waiting}</p>
              {model.proposal.canApprove ? (
                <form method="post" action={action} aria-label="Approve this proposal">
                  {hidden('approve', order.market)}
                  <input type="hidden" name="proposalId" value={model.proposal.id} />
                  <button type="submit" className="primary">Approve</button>
                </form>
              ) : null}
              {model.proposal.canDecide ? (
                <form method="post" action={action} aria-label="Reject this proposal">
                  {hidden('reject', order.market)}
                  <input type="hidden" name="proposalId" value={model.proposal.id} />
                  <label>
                    Reason <input name="reason" dir="auto" maxLength={NOTE_MAX} required autoComplete="off" />
                  </label>{' '}
                  <button type="submit">Reject</button>
                </form>
              ) : null}
            </div>
          ) : null}
          {model.forms.map((f) => (
            <form key={f.outcome} method="post" action={action} className="card" aria-label={f.title}>
              <h2>{f.title}</h2>
              {hidden('propose', order.market)}
              <input type="hidden" name="outcome" value={f.outcome} />
              {f.fields.map((name) => (
                <p key={name}>{INPUTS[name]}</p>
              ))}
              <button type="submit">Propose</button> <span className="muted">Nothing moves until a different finance member approves it.</span>
            </form>
          ))}
        </>
      ) : null}
    </>
  );
}
