// A01 Customer 360: identity (masked), KYC, memberships, balances, cards, open cases, consents,
// assistant grants and the audit trail. Everything the member or a merchant typed is text.
import { randomUUID } from 'node:crypto';
import { notFound } from 'next/navigation';
import { customer360, REASON_MAX, grantDoneWords, grantErrorWords, grantProblemWords, REVOKE_WARNING, type GrantView } from '../../../src/customers/customer360.ts';
import { grantHref } from '../../../src/customers/grant-activity.ts';
import { canReadRisk, TIER_WORDS } from '../../../src/customers/risk-tier.ts';
import { getAdminData } from '../../../src/data/index.ts';
import { currentActor } from '../../../src/ui/actor.ts';

function Grant({ partyId, g }: { partyId: string; g: GrantView }) {
  return (
    <>
      <p>
        <bdi>{g.clientName}</bdi>{' '}
        <span className="muted">
          · <bdi>{g.can.join(', ')}</bdi> · {g.connected} · {g.lastUsed}
        </span>
        {g.revoked ? (
          <>
            {' '}
            <span className="tag">{g.revoked}</span>
          </>
        ) : null}{' '}
        <a href={grantHref(partyId, g.id)} aria-label={`Activity of ${g.clientName}`}>
          Activity
        </a>
      </p>
      {g.revocable ? (
        <form method="post" action={`/customers/${encodeURIComponent(partyId)}/grants/${encodeURIComponent(g.id)}/revoke`} aria-label={`Revoke ${g.clientName}`}>
          <input type="hidden" name="key" value={randomUUID()} />
          <p>{REVOKE_WARNING}</p>
          <input name="reason" placeholder="Why" maxLength={REASON_MAX} required aria-label={`Reason to revoke ${g.clientName}`} />{' '}
          <label>
            <input type="checkbox" name="confirm" value="yes" required /> Yes, revoke this grant
          </label>{' '}
          <button type="submit" className="danger">
            Revoke
          </button>
        </form>
      ) : null}
    </>
  );
}

export default async function CustomerPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params;
  const sp = (await searchParams) ?? {};
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const record = await (await getAdminData()).getCustomer(id);
  if (!record) notFound();
  const actor = await currentActor();
  const v = customer360(record, new Date(), actor);
  const readsRisk = v.riskTier ? canReadRisk(actor) : false;
  const error = grantErrorWords(one('error')) ?? grantProblemWords(one('problem'));
  const done = grantDoneWords(one('done'));
  return (
    <>
      <h1>
        {v.displayName} <span className="muted">· {v.mode}</span>
      </h1>
      <p>
        {v.flags.map((f) => (
          <span key={f} className={`tag ${f === 'open_case' || f === 'past_due' ? 'amber' : 'red'}`} style={{ marginRight: 6 }}>
            {f}
          </span>
        ))}
      </p>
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
      <div className="grid">
        <div className="card">
          <h2>Identity</h2>
          <dl>
            <dt>Phone</dt>
            <dd>{v.phoneMasked}</dd>
            <dt>Email</dt>
            <dd>{v.emailMasked ?? '—'}</dd>
            <dt>Locale</dt>
            <dd>{v.locale}</dd>
            <dt>Member since</dt>
            <dd>{v.memberSince}</dd>
            <dt>KYC</dt>
            <dd>
              {v.kyc.status} {v.kyc.tier ? `· ${v.kyc.tier}` : ''} {v.kyc.provider ? `· ${v.kyc.provider}` : ''} {v.kyc.checkedAt ? `· ${v.kyc.checkedAt.slice(0, 10)}` : ''}
            </dd>
            {v.riskTier ? (
              <>
                <dt>Risk level</dt>
                <dd>
                  {TIER_WORDS[v.riskTier]}
                  {readsRisk ? (
                    <>
                      {' '}
                      · <a href={`/customers/${encodeURIComponent(v.partyId)}/risk-tier`}>details</a>
                    </>
                  ) : null}
                </dd>
              </>
            ) : null}
            <dt>Party id</dt>
            <dd>
              <code>{v.partyId}</code>
            </dd>
          </dl>
        </div>
        <div className="card">
          <h2>Balances</h2>
          <table>
            <thead>
              <tr>
                <th>Account</th>
                <th>Available</th>
                <th>Holds</th>
                <th>Total</th>
              </tr>
            </thead>
            <tbody>
              {v.balances.map((b) => (
                <tr key={b.id}>
                  <td>{b.currency}</td>
                  <td>{b.available}</td>
                  <td>{b.holds}</td>
                  <td>{b.total}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="card">
          <h2>Memberships</h2>
          {v.memberships.length === 0 ? <p className="muted">None</p> : null}
          {v.memberships.map((m) => (
            <p key={m.id}>
              <strong>{m.planCode}</strong> <span className={`tag ${m.status === 'active' ? 'green' : 'amber'}`}>{m.status}</span>
              <br />
              <span className="muted">
                {m.funderName ? `Funded by ${m.funderName}` : ''} {m.institutionName ? `· ${m.institutionName}` : ''} {m.currentPeriodEnd ? `· until ${m.currentPeriodEnd.slice(0, 10)}` : ''}
              </span>
            </p>
          ))}
        </div>
        <div className="card">
          <h2>Cards</h2>
          {v.cards.length === 0 ? <p className="muted">None</p> : null}
          {v.cards.map((c) => (
            <p key={c.id}>
              {c.type} ····{c.last4} <span className={`tag ${c.status === 'active' ? 'green' : c.status === 'frozen' ? 'red' : ''}`}>{c.status}</span> <span className="muted">· {c.tokens} wallet token(s)</span>
            </p>
          ))}
        </div>
        <div className="card">
          <h2>Open cases</h2>
          {v.openCases.length === 0 ? <p className="muted">None</p> : null}
          {v.openCases.map((k) => (
            <p key={k.id}>
              <span className={`tag ${k.severity}`}>{k.severity}</span> {k.kind} · {k.status} · opened {k.openedAt.slice(0, 10)}
            </p>
          ))}
        </div>
        <div className="card">
          <h2>Consents</h2>
          {v.consents.map((c) => (
            <p key={`${c.document}-${c.version}`}>
              {c.document} <code>{c.version}</code> <span className="muted">accepted {c.acceptedAt.slice(0, 10)}</span> · <a href={`/legal/${c.document}/${c.version}.pdf`}>PDF</a>
            </p>
          ))}
        </div>
        <div className="card">
          <h2>Assistants</h2>
          {v.activeGrants.length === 0 && v.revokedGrants.length === 0 ? <p className="muted">None</p> : null}
          {[...v.activeGrants, ...v.revokedGrants].map((g) => (
            <Grant key={g.id} partyId={v.partyId} g={g} />
          ))}
        </div>
        <div className="card">
          <h2>Fee authorizations</h2>
          {v.feeAuthorizations.length === 0 ? <p className="muted">None</p> : null}
          {v.feeAuthorizations.map((a) => (
            <p key={a.id}>
              {a.holder} <span className="muted">· signed as {a.signedAs} · version {a.version} · {a.fee} · granted {a.granted} ·</span> <span className={`tag ${a.status === 'Live' ? 'green' : ''}`}>{a.status}</span>
            </p>
          ))}
        </div>
      </div>
      <h2>Audit trail</h2>
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Actor</th>
            <th>Action</th>
            <th>Detail</th>
          </tr>
        </thead>
        <tbody>
          {v.audit.map((a, i) => (
            <tr key={i}>
              <td>{a.at.slice(0, 16).replace('T', ' ')}</td>
              <td>{a.actor}</td>
              <td>{a.action}</td>
              <td>{a.detail ?? ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
