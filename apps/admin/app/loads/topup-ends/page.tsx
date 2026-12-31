// The per-diem loads that wait for finance (T-2392, REQ-WAL-016, REQ-ADM-005): each with the memo to look for at the bank, its open proposal
// and the two-person end of T-2381: finance proposes what it read at the bank, and a different finance member approves or rejects the proposal
// shown. What an approval records is said before each button, and that it sends no money. No form is filled in from an answer.
import { randomUUID } from 'node:crypto';
import { Fragment } from 'react';
import { MARKETS, type Fact } from '../../../src/addons/view.ts';
import { getAdminData } from '../../../src/data/index.ts';
import { AdminDataError, type AdminActor, type TopUpEndLoad, type TopUpEndMarket, type TopUpEndOutcome } from '../../../src/data/types.ts';
import { money$ } from '../../../src/institutions/view.ts';
import { ACTIONS_HREF, blockedBy, CONDITION_WORDS, doneWords, errorWords, OUTCOME_WORDS, REASON_MAX, recordWords, TOPUP_ENDS_HREF, topUpEndModel, type TopUpEndAction } from '../../../src/loads/topup-ends.ts';
import { currentActor } from '../../../src/ui/actor.ts';
import { ownApprovalHere } from '../../../src/ui/own-approval.ts';

const FORM_LABELS: Record<TopUpEndOutcome, string> = { topup_paid: 'Propose top-up at the bank', paid_by_hand: 'Propose paid by hand', payer_repaid: 'Propose payer repaid' };
const FIELD_LABELS: Record<TopUpEndOutcome, { reference: string; day: string }> = {
  topup_paid: { reference: 'The bank’s payment reference', day: 'Day paid' },
  paid_by_hand: { reference: 'The reference of the payment made by hand', day: 'Day paid' },
  payer_repaid: { reference: 'The reference of the repayment', day: 'Day repaid' },
};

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

function Load({ load, actor, blocked }: { load: TopUpEndLoad; actor: AdminActor; blocked: boolean }) {
  const model = topUpEndModel(load, actor, new Date(), blocked, ownApprovalHere());
  const { proposal } = model;
  const hidden = (name: TopUpEndAction) => (
    <>
      <input type="hidden" name="action" value={name} />
      <input type="hidden" name="market" value={load.market} />
      <input type="hidden" name="loadId" value={load.id} />
      <input type="hidden" name="key" value={randomUUID()} />
    </>
  );
  return (
    <section className="card">
      <h2>
        {money$(load.amount)}, load {load.id.slice(-8)}
      </h2>
      <Facts facts={model.facts} />
      {load.attempt ? null : <p>No attempt was marked for this load, so it has no memo.</p>}
      {model.closed ? <p className="tag">{model.closed}</p> : null}
      {proposal ? (
        <>
          <h3>Proposal waiting for a second finance member</h3>
          <Facts facts={proposal.facts} />
          <p>{CONDITION_WORDS[proposal.outcome]}</p>
          <p>{recordWords(proposal.outcome, load.amount)}</p>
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
      {model.withheld.map((w) => (
        <p key={w} className="muted">
          {w}
        </p>
      ))}
      {model.offered.length ? (
        <div className="grid">
          {model.offered.map((outcome) => {
            // A repayment of a load whose payment came back may be the return itself: it then has no reference or day of its own.
            const optional = outcome === 'payer_repaid' && load.returned;
            return (
              <form key={outcome} method="post" action={ACTIONS_HREF} aria-label={FORM_LABELS[outcome]}>
                <h3>{OUTCOME_WORDS[outcome]}</h3>
                {hidden('propose')}
                <input type="hidden" name="outcome" value={outcome} />
                <p>{CONDITION_WORDS[outcome]}</p>
                {optional ? <p>The payment of this load came back, so the reference and the day may both be left empty.</p> : null}
                <p>
                  <label>
                    {FIELD_LABELS[outcome].reference} (never an account or card number)
                    <br />
                    <input name="reference" dir="auto" maxLength={64} required={!optional} autoComplete="off" />
                  </label>
                </p>
                <p>
                  <label>
                    {FIELD_LABELS[outcome].day}
                    <br />
                    <input name="paidOn" type="date" required={!optional} autoComplete="off" />
                  </label>
                </p>
                <p className="muted">Proposing changes nothing on the load. {recordWords(outcome, load.amount)}</p>
                <button type="submit">{FORM_LABELS[outcome]}</button>
              </form>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}

export default async function TopUpEndsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const actor = await currentActor();
  const market = MARKETS.find((m) => m === one('market'));
  let markets: TopUpEndMarket[] = [];
  let unread: string | undefined;
  try {
    markets = (await (await getAdminData()).listTopUpEnds({ ...(market ? { market, cursor: one('cursor') } : {}) }, actor)).markets;
  } catch (e) {
    if (!(e instanceof AdminDataError)) throw e;
    unread = e.code !== 'FORBIDDEN' ? 'The per-diem loads could not be read. Reload before doing anything else.' : e.field === 'session' ? errorWords('SESSION_ENDED') : 'Only admins, finance and ops see these loads.';
  }
  const blocked = blockedBy(sp);
  const error = errorWords(one('error'));
  const done = doneWords(one('done'));
  return (
    <>
      <h1>Per-diem loads</h1>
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
          <a href={TOPUP_ENDS_HREF}>Reload the per-diem loads</a>
        </p>
      ) : null}
      <p className="muted">
        These loads were collected, and their top-up to the per-diem needs finance: its case was dismissed, or the payment of the load came back. Read the bank before you propose, by the memo of the load. This page sends no money. Never type an account or card number here.
      </p>
      {markets.map((m) => (
        <Fragment key={m.market}>
          {m.unread ? (
            <p className="tag red" role="alert">
              The per-diem loads of {m.market} could not be read. Reload before doing anything else.
            </p>
          ) : m.items.length === 0 ? (
            <p className="muted">No per-diem load waits for finance in {m.market}.</p>
          ) : null}
          {m.items.map((l) => (
            <Load key={l.id} load={l} actor={actor} blocked={blocked(l.id)} />
          ))}
          {m.nextCursor ? <a href={`${TOPUP_ENDS_HREF}?${new URLSearchParams({ market: m.market, cursor: m.nextCursor }).toString()}`}>More per-diem loads in {m.market}</a> : null}
        </Fragment>
      ))}
    </>
  );
}
