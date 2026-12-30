// The payouts held as unconfirmed (T-2165, REQ-PO-002, REQ-ADM-002, REQ-ADM-005): each with what the bank is asked by, its open proposal and
// the two-person end of T-2163: finance proposes paid or not paid, and a different finance member approves or rejects the proposal shown.
// What an approval posts is said before each button. No form is filled in from an answer.
import { randomUUID } from 'node:crypto';
import { Fragment } from 'react';
import { MARKETS, type Fact } from '../../../src/addons/view.ts';
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError, type AdminActor, type HeldPayout, type HeldPayoutMarket } from '../../../src/data/types.ts';
import { money$ } from '../../../src/institutions/view.ts';
import { ACTIONS_HREF, blockedBy, doneWords, errorWords, HELD_HREF, heldModel, NOT_PAID_RULE, postingWords, REASON_MAX, type PayoutEndAction } from '../../../src/payouts/view.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { ownApprovalHere } from '../../../src/ui/own-approval.ts';

function Facts({ facts }: { facts: Fact[] }) {
  return (
    <dl>
      {facts.map((f) => (
        <Fragment key={f.label}>
          <dt>{f.label}</dt>
          <dd>
            <bdi>{f.value}</bdi>
          </dd>
        </Fragment>
      ))}
    </dl>
  );
}

function Held({ payout, actor, blocked }: { payout: HeldPayout; actor: AdminActor; blocked: boolean }) {
  const model = heldModel(payout, actor, new Date(), blocked, ownApprovalHere());
  const { proposal } = model;
  const hidden = (name: PayoutEndAction) => (
    <>
      <input type="hidden" name="action" value={name} />
      <input type="hidden" name="market" value={payout.market} />
      <input type="hidden" name="payoutId" value={payout.id} />
      <input type="hidden" name="key" value={randomUUID()} />
    </>
  );
  return (
    <section className="card">
      <h2>
        {money$(payout.amount)}, held payout {payout.id.slice(-8)}
      </h2>
      <Facts facts={model.facts} />
      {proposal ? (
        <>
          <h3>Proposal waiting for a second finance member</h3>
          <Facts facts={proposal.facts} />
          <p>{postingWords(proposal.outcome, payout.amount)}</p>
          {proposal.outcome === 'not_paid' ? <p>{NOT_PAID_RULE}</p> : null}
          <p>{proposal.waiting}</p>
          {proposal.canApprove ? (
            <form method="post" action={ACTIONS_HREF} aria-label="Approve this proposal">
              {hidden('approve')}
              <input type="hidden" name="proposalId" value={proposal.id} />
              <button type="submit" className="primary">Approve</button>
            </form>
          ) : null}
          {proposal.canReject ? (
            <form method="post" action={ACTIONS_HREF} aria-label="Reject this proposal">
              {hidden('reject')}
              <input type="hidden" name="proposalId" value={proposal.id} />
              <label>
                Reason <input name="reason" dir="auto" maxLength={REASON_MAX} required autoComplete="off" />
              </label>{' '}
              <button type="submit">Reject</button>
            </form>
          ) : null}
        </>
      ) : null}
      {model.canPropose ? (
        <div className="grid">
          <form method="post" action={ACTIONS_HREF} aria-label="Propose paid">
            <h3>Paid at the bank</h3>
            {hidden('propose')}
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
            <p className="muted">Proposing posts nothing. {postingWords('paid', payout.amount)}</p>
            <button type="submit">Propose paid</button>
          </form>
          <form method="post" action={ACTIONS_HREF} aria-label="Propose not paid">
            <h3>Not paid</h3>
            {hidden('propose')}
            <input type="hidden" name="outcome" value="not_paid" />
            <p>{NOT_PAID_RULE}</p>
            <p className="muted">Proposing posts nothing. {postingWords('not_paid', payout.amount)}</p>
            <button type="submit">Propose not paid</button>
          </form>
        </div>
      ) : null}
    </section>
  );
}

export default async function HeldPayoutsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const actor = await currentActor();
  const market = MARKETS.find((m) => m === one('market'));
  let markets: HeldPayoutMarket[] = [];
  let unread: string | undefined;
  try {
    markets = (await (await getAdminData()).listHeldPayouts({ ...(market ? { market, cursor: one('cursor') } : {}) }, actor)).markets;
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    unread = e.code !== 'FORBIDDEN' ? 'The held payouts could not be read. Reload before doing anything else.' : e.field === 'session' ? errorWords('SESSION_ENDED') : 'Only admins, finance and ops see held payouts.';
  }
  const blocked = blockedBy(sp);
  const error = errorWords(one('error'));
  const done = doneWords(one('done'));
  return (
    <>
      <h1>Held payouts</h1>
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
      {error || unread ? (
        <p>
          <a href={HELD_HREF}>Reload the held payouts</a>
        </p>
      ) : null}
      <p className="muted">
        The bank did not give the outcome of these payouts. Ask the bank named in the payout’s case by the payout’s key or its reference (RUN-01: for other_provider, ask the provider the case names). A payout is ended here only when the bank’s status cannot end it and finance has the bank’s answer in writing (RUN-01). This page sends
        nothing to the bank. Never type an account or card number here.
      </p>
      {markets.map((m) => (
        <Fragment key={m.market}>
          {m.unread ? (
            <p className="tag red" role="alert">
              The held payouts of {m.market} could not be read. Reload before doing anything else.
            </p>
          ) : m.items.length === 0 ? (
            <p className="muted">No held payouts in {m.market}.</p>
          ) : null}
          {m.items.map((p) => (
            <Held key={p.id} payout={p} actor={actor} blocked={blocked(p.id)} />
          ))}
          {m.nextCursor ? <a href={`${HELD_HREF}?${new URLSearchParams({ market: m.market, cursor: m.nextCursor }).toString()}`}>More held payouts in {m.market}</a> : null}
        </Fragment>
      ))}
    </>
  );
}
