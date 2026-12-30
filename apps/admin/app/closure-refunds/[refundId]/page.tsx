// One closure refund that is paid by hand (T-2135, REQ-WAL-005, REQ-ADM-005): its amounts, its state and the two-person settlement of
// T-2134: finance proposes paid or not paid, and a different finance member approves or rejects the proposal shown, named by its id.
// The page sends no money. A form shown after a lost answer carries the key that was sent. No form is filled in from an answer.
import { randomUUID } from 'node:crypto';
import { Fragment } from 'react';
import { notFound } from 'next/navigation';
import type { Fact } from '../../../src/addons/view.ts';
import { actionsHref, doneWords, errorWords, REASON_MAX, refundHref, refundModel, resendOf, type ClosureRefundAction } from '../../../src/closure-refunds/view.ts';
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError, type ClosureRefundDetail } from '../../../src/data/types.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { ownApprovalHere } from '../../../src/ui/own-approval.ts';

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

export default async function ClosureRefundPage({ params, searchParams }: { params: Promise<{ refundId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { refundId } = await params;
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const actor = await currentActor();
  let refund: ClosureRefundDetail | undefined;
  let unread: string | undefined;
  try {
    refund = await (await getAdminData()).getClosureRefund(refundId, actor);
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    unread = 'This refund could not be read. Reload before doing anything else.';
  }
  if (!refund && !unread) notFound();
  const resend = resendOf(sp);
  const error = errorWords(one('error'));
  const done = doneWords(one('done'));
  const model = refund ? refundModel(refund, actor, new Date(), resend, ownApprovalHere()) : undefined;
  const action = actionsHref(refundId);
  // A reload keeps the query of a lost answer, and with it the key.
  const query = resend ? `?${new URLSearchParams({ error: `${resend.action}_unknown`, key: resend.key, ...(resend.proposalId ? { proposalId: resend.proposalId } : {}) }).toString()}` : '';
  const hidden = (name: ClosureRefundAction, market: string) => (
    <>
      <input type="hidden" name="action" value={name} />
      <input type="hidden" name="market" value={market} />
      <input type="hidden" name="key" value={resend?.action === name ? resend.key : randomUUID()} />
    </>
  );
  return (
    <>
      <p>
        <a href="/ops">← Ops queue</a>
      </p>
      <h1>Closure refund paid by hand</h1>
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
      {unread || resend ? (
        <p>
          <a href={`${refundHref(refundId)}${query}`}>Reload this refund</a>
        </p>
      ) : null}
      {refund && model ? (
        <>
          <p className="muted">This page records what happened; it sends no money. Before anything is paid, check the refund at the funding provider, and follow RUN-17. Never type an account or card number here.</p>
          <div className="card">
            <Facts facts={model.facts} />
          </div>
          {model.settling ? <p className="muted">{model.settling}</p> : null}
          {model.proposal ? (
            <div className="card">
              <h2>Proposal waiting for a second finance member</h2>
              <Facts facts={model.proposal.facts} />
              <p>{model.proposal.waiting}</p>
              {model.proposal.canApprove ? (
                <form method="post" action={action} aria-label="Approve this proposal">
                  {hidden('approve', refund.market)}
                  <input type="hidden" name="proposalId" value={model.proposal.id} />
                  <button type="submit" className="primary">Approve</button>
                </form>
              ) : null}
              {model.proposal.canReject ? (
                <form method="post" action={action} aria-label="Reject this proposal">
                  {hidden('reject', refund.market)}
                  <input type="hidden" name="proposalId" value={model.proposal.id} />
                  <label>
                    Reason <input name="reason" dir="auto" maxLength={REASON_MAX} required autoComplete="off" />
                  </label>{' '}
                  <button type="submit">Reject</button>
                </form>
              ) : null}
            </div>
          ) : null}
          {model.repeatApproval ? (
            <form method="post" action={action} className="card" aria-label="Send the approval again">
              {hidden('approve', refund.market)}
              <input type="hidden" name="proposalId" value={model.repeatApproval} />
              <p>The refund reads paid. Sending the same approval again records nothing twice, and finishes closing the account if that did not run.</p>
              <button type="submit">Send the approval again</button>
            </form>
          ) : null}
          {model.canPropose ? (
            <>
              <form method="post" action={action} className="card" aria-label="Propose paid">
                <h2>Paid at the bank</h2>
                {hidden('propose', refund.market)}
                <input type="hidden" name="outcome" value="paid" />
                <p>
                  <label>
                    The bank’s payment reference (never an account or card number)
                    <br />
                    <input name="reference" dir="auto" maxLength={64} required autoComplete="off" />
                  </label>
                </p>
                <p>
                  <label>
                    Day paid
                    <br />
                    <input name="paidOn" type="date" required autoComplete="off" />
                  </label>
                </p>
                <button type="submit">Propose paid</button> <span className="muted">Nothing moves until a different finance member approves it.</span>
              </form>
              <form method="post" action={action} className="card" aria-label="Propose not paid">
                <h2>Not paid</h2>
                {hidden('propose', refund.market)}
                <input type="hidden" name="outcome" value="not_paid" />
                <p>Approving returns the amount to the member’s Zuz wallet and ends this refund. Propose it only when no payment was made.</p>
                <button type="submit">Propose not paid</button>
              </form>
            </>
          ) : null}
        </>
      ) : null}
    </>
  );
}
