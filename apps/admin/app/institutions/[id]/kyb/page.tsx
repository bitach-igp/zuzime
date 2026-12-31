// An institution's KYB review (T-0926, REQ-INS-010, REQ-INS-011, ADR-017):
// - the decision and what each money capability does under it;
// - the people, with their KYC tier, and for compliance a form that adds one (T-1796), linked to their Zuz account when it is known (T-2310);
// - the bank's identity check of a person, and for compliance a form that records it for a control person (T-2346);
// - every check, with its result and evidence reference;
// - for compliance, a form that records a check by hand and one that runs the provider checks (T-1797);
// - Dispose on each open hit;
// - Decide, with every blocking reason in words before anything is sent;
// - Approve for the second reviewer of a high-risk approval, never its proposer.
// Support reads the page with no buttons. Names and notes are staff text, shown as text. No document is uploaded
// or shown: only the reference to where the evidence is kept.
import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getAdminData } from '../../../../src/data/index.ts';
import { accountChoices, bankCheckChoices, bankCheckProblem, bankCheckProblemWords, bankCheckWords, blockingWords, canAddPerson, canApprove, canDispose, canRecordCheck, capabilities, CHECK_KINDS, checkProblem, checkProblemWords, hitsInTheWay, decisionProblem, decisionProblemWords, isCompliance, kindWords, kybErrorWords, personProblem, personProblemWords, RESULT_WORDS, ROLE_WORDS, runProblem, runProblemWords, STATUS_WORDS, subjectOf } from '../../../../src/institutions/kyb.ts';
import { currentActor } from '../../../../src/ui/actor.ts';
import { ActionNotices, ReadFailed, tryRead } from '../../../../src/ui/read-failed.tsx';
import { ownApprovalHere, OWN_APPROVAL_WORDS } from '../../../../src/ui/own-approval.ts';

const DONE: Record<string, string> = {
  person_added: 'Added. The record below lists the person.',
  bank_check_recorded: 'Recorded. The person’s line below shows the bank’s check.',
  check_recorded: 'Recorded. The checks below show it.',
  checks_run: 'The provider checks ran. The checks below show what was answered.',
  disposed: 'Disposed of. The record below shows the outcome.',
  decided: 'Decided. The institution’s capabilities below follow the new decision.',
  awaiting_second_approval: 'Proposed. A high-risk approval waits for a second compliance member.',
  approved: 'Approved by a second compliance member.',
};

export default async function KybPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id } = await params;
  const sp = await searchParams;
  const actor = await currentActor();
  const data = await getAdminData();
  const read = await tryRead(() => Promise.all([data.getInstitution(id, actor), data.getKyb(id, actor)]));
  const one = (key: string) => (typeof sp[key] === 'string' ? sp[key] : undefined);
  const error = kybErrorWords(one('error'));
  const problems = (one('problem') ?? '').split(',').map((p) => decisionProblem(p)).filter((p) => p !== undefined);
  const personProblems = (one('person') ?? '').split(',').map((p) => personProblem(p)).filter((p) => p !== undefined);
  const bankProblems = (one('bank') ?? '').split(',').map((p) => bankCheckProblem(p)).filter((p) => p !== undefined);
  const checkProblems = (one('check') ?? '').split(',').map((p) => checkProblem(p)).filter((p) => p !== undefined);
  const runProblems = (one('run') ?? '').split(',').map((p) => runProblem(p)).filter((p) => p !== undefined);
  const done = DONE[one('done') ?? ''];
  if (!read) {
    const words = [...problems.map(decisionProblemWords), ...personProblems.map(personProblemWords), ...bankProblems.map(bankCheckProblemWords), ...checkProblems.map(checkProblemWords), ...runProblems.map(runProblemWords)];
    return <ReadFailed title="KYB" path={`/institutions/${encodeURIComponent(id)}/kyb`} query={sp} error={error} done={done} problems={words} />;
  }
  const [inst, k] = read.value;
  if (!inst || !k) notFound();
  const hits = hitsInTheWay(k);
  const unchecked = bankCheckChoices(k);
  const subjects = [undefined, ...k.people.map((p) => p.id)];
  const action = `/institutions/${encodeURIComponent(inst.id)}/kyb/actions`;
  const compliance = isCompliance(actor);
  return (
    <>
      <p>
        <Link href={`/institutions/${encodeURIComponent(inst.id)}`}>← {inst.name}</Link>
      </p>
      <h1>
        KYB · {inst.name} <span className="tag">{inst.market}</span>
      </h1>
      <ActionNotices error={error} done={done} />

      <div className="grid">
        <div className="card" data-testid="kyb-decision">
          <h2>Decision</h2>
          <p>
            <strong>{STATUS_WORDS[k.decision.status]}</strong>
            {k.decision.risk ? ` · ${k.decision.risk} risk` : null}
            {k.decision.decidedAt ? <span className="muted"> · {k.decision.decidedAt.slice(0, 10)}</span> : null}
          </p>
          {k.decision.reasons.length ? <p className="muted">{k.decision.reasons.join('; ')}</p> : null}
          <ul>
            {capabilities(k).map((c) => (
              <li key={c.capability}>
                <span className={`tag ${c.open ? 'green' : 'red'}`}>{c.open ? 'open' : 'closed'}</span> {c.capability}
                {c.why ? <span className="muted"> · {c.why}</span> : null}
              </li>
            ))}
          </ul>
        </div>
        <div className="card">
          <h2>People</h2>
          {k.people.length === 0 ? (
            <p className="muted">No one is named yet.</p>
          ) : (
            <ul>
              {k.people.map((p) => (
                <li key={p.id}>
                  {p.fullName} · {p.roles.join(', ')} · <span className={`tag ${p.linked ? 'green' : 'amber'}`}>{p.linked ? 'linked' : 'not linked'}</span>{' '}
                  <span className={`tag ${p.kycTier === 'T2' ? 'green' : 'amber'}`}>{p.kycTier ?? 'no KYC'}</span>
                  {p.partyId ? (
                    <>
                      {' · '}
                      <a href={`/customers/${encodeURIComponent(p.partyId)}`}>their account</a>
                    </>
                  ) : null}
                  {p.replaced ? <span className="muted"> · replaced by the linked entry added later; a hit on this one still counts</span> : null}
                  {p.identityCheck ? <div className="muted">{bankCheckWords(p)}</div> : null}
                </li>
              ))}
            </ul>
          )}
          {canAddPerson(actor) ? (
            <form method="post" action={action} aria-label="Add a person">
              <h3>Add a person</h3>
              <input type="hidden" name="action" value="add-person" />
              <input type="hidden" name="key" value={randomUUID()} />
              <label>
                Full name
                <br />
                <input name="fullName" required maxLength={200} aria-invalid={personProblems.some((p) => p.startsWith('name'))} />
              </label>
              <fieldset aria-invalid={personProblems.some((p) => p.startsWith('role'))}>
                <legend>Roles</legend>
                {Object.entries(ROLE_WORDS).map(([value, words]) => (
                  <label key={value}>
                    <input type="checkbox" name="roles" value={value} /> {words}{' '}
                  </label>
                ))}
              </fieldset>
              <label>
                Their Zuz account (optional)
                <br />
                <input name="partyId" list="kyb-accounts" maxLength={36} autoComplete="off" spellCheck={false} aria-invalid={personProblems.includes('account')} />
              </label>
              <datalist id="kyb-accounts">
                {accountChoices(inst.staff).map((s) => (
                  <option key={s.partyId} value={s.partyId}>
                    {s.words}
                  </option>
                ))}
              </datalist>
              <p className="muted">
                Choose one of the institution’s active staff, or paste the party id from the person’s customer page. To link someone already on the record, add them again with the same name and roles: each linked entry takes the place of one earlier entry. A link cannot be changed afterwards.
              </p>
              {personProblems.length ? (
                <ul role="alert">
                  {personProblems.map((p) => (
                    <li key={p} className="tag red">
                      {personProblemWords(p)}
                    </li>
                  ))}
                </ul>
              ) : null}
              <button type="submit">Add person</button>
            </form>
          ) : null}
          {compliance ? (
            <form method="post" action={action} aria-label="Record the bank’s identity check">
              <h3>Record the bank’s identity check</h3>
              {unchecked.length ? (
                <>
                  <input type="hidden" name="action" value="record-bank-check" />
                  <input type="hidden" name="key" value={randomUUID()} />
                  <label>
                    Control person the bank checked
                    <br />
                    <select name="personId" required defaultValue="" aria-invalid={bankProblems.includes('person')}>
                      <option value="">—</option>
                      {unchecked.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.fullName} · {p.roles.join(', ')}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    The bank’s reference (optional)
                    <br />
                    <input name="reference" maxLength={200} autoComplete="off" aria-invalid={bankProblems.includes('reference_long')} />
                  </label>
                  <label>
                    Note (where the evidence is kept)
                    <br />
                    <input name="note" required maxLength={500} autoComplete="off" aria-invalid={bankProblems.some((p) => p.startsWith('note'))} />
                  </label>
                  <p className="muted">
                    Record it once the bank says that its check passed. Never enter an identity document or its number, here or in the reference. It counts until the next decision about the institution, whatever the decision is.
                  </p>
                </>
              ) : (
                <p className="muted">No control person needs a bank’s check now.</p>
              )}
              {bankProblems.length ? (
                <ul role="alert">
                  {bankProblems.map((p) => (
                    <li key={p} className="tag red">
                      {bankCheckProblemWords(p)}
                    </li>
                  ))}
                </ul>
              ) : null}
              {unchecked.length ? <button type="submit">Record the bank’s check</button> : null}
            </form>
          ) : null}
        </div>
      </div>

      <h2>Checks</h2>
      <table>
        <thead>
          <tr>
            <th>Check</th>
            <th>About</th>
            <th>Result</th>
            <th>Evidence</th>
            <th>Checked</th>
            <th>Disposition</th>
          </tr>
        </thead>
        <tbody>
          {k.checks.map((c) => (
            <tr key={c.id} id={`check-${c.id}`}>
              <td>{kindWords(c.kind)}</td>
              <td>{subjectOf(k, c.personId)}</td>
              <td>
                <span className={`tag ${c.result === 'clear' ? 'green' : c.result === 'hit' ? 'red' : 'amber'}`}>{c.result}</span>
              </td>
              <td>
                {c.provider}
                {c.evidenceRef ? ` · ${c.evidenceRef}` : null}
              </td>
              <td>{c.checkedAt.slice(0, 10)}</td>
              <td>
                {c.disposition ? (
                  <>
                    <span className={`tag ${c.disposition.outcome === 'true_match' ? 'red' : 'green'}`}>{c.disposition.outcome.replace('_', ' ')}</span> {c.disposition.note}
                  </>
                ) : canDispose(c, actor) ? (
                  <form method="post" action={action} className="inline" aria-label={`Dispose of the ${kindWords(c.kind)} hit on ${subjectOf(k, c.personId)}`}>
                    <input type="hidden" name="action" value="dispose" />
                    <input type="hidden" name="checkId" value={c.id} />
                    <select name="outcome" defaultValue="false_positive" aria-label="Outcome">
                      <option value="false_positive">False positive</option>
                      <option value="true_match">True match</option>
                    </select>{' '}
                    <input name="note" placeholder="Why" required maxLength={1000} aria-label="Note" />{' '}
                    <button type="submit">Dispose</button>
                  </form>
                ) : c.result === 'hit' && (c.kind === 'sanctions' || c.kind === 'pep') ? (
                  <span className="muted">Open: compliance disposes of it</span>
                ) : c.result === 'hit' ? (
                  <span className="muted">No disposition: an approval needs a later clear{c.kind === 'exempt_status' ? ' or excepted' : ''} result</span>
                ) : (
                  '—'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {canRecordCheck(actor) ? (
        <div className="grid">
          <form method="post" action={action} className="card" aria-label="Record a check">
            <h3>Record a check</h3>
            <input type="hidden" name="action" value="record-check" />
            <label>
              Check and who it is about
              <br />
              <select name="check" required defaultValue="" aria-invalid={checkProblems.some((p) => p === 'kind' || p === 'about' || p === 'hit')}>
                <option value="">—</option>
                {subjects.map((personId) => (
                  <optgroup key={personId ?? 'institution'} label={subjectOf(k, personId)}>
                    {CHECK_KINDS.filter((kind) => !hits.some((c) => c.kind === kind && c.personId === personId)).map((kind) => (
                      <option key={kind} value={`${kind}:${personId ?? 'institution'}`}>
                        {kindWords(kind)}: {subjectOf(k, personId)}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            {hits.length ? (
              <ul>
                {hits.map((c) => (
                  <li key={c.id}>
                    The {kindWords(c.kind)} of {subjectOf(k, c.personId)} is a hit, so no new result is offered. <a href={`#check-${c.id}`}>Go to its disposition</a>
                  </li>
                ))}
              </ul>
            ) : null}
            <label>
              Result
              <br />
              <select name="result" required defaultValue="" aria-invalid={checkProblems.includes('result')}>
                <option value="">—</option>
                {Object.entries(RESULT_WORDS).map(([value, words]) => (
                  <option key={value} value={value}>
                    {words}
                  </option>
                ))}
              </select>
            </label>
            <p className="muted">Excepted needs a reason. An excepted screening still does not open an approval.</p>
            <label>
              Evidence reference (where it is kept)
              <br />
              <input name="evidenceRef" required maxLength={500} aria-invalid={checkProblems.some((p) => p.startsWith('evidence'))} />
            </label>
            <label>
              Reason
              <br />
              <textarea name="reason" rows={2} maxLength={750} aria-invalid={checkProblems.some((p) => p.startsWith('reason'))} />
            </label>
            {checkProblems.length ? (
              <ul role="alert">
                {checkProblems.map((p) => (
                  <li key={p} className="tag red">
                    {checkProblemWords(p)}
                  </li>
                ))}
              </ul>
            ) : null}
            <button type="submit">Record check</button>
          </form>
          <form method="post" action={action} className="card" aria-label="Run the provider checks">
            <h3>Run the provider checks</h3>
            <input type="hidden" name="action" value="run-checks" />
            <label>
              Registry number
              <br />
              <input name="identifier" required maxLength={20} aria-invalid={runProblems.some((p) => p.startsWith('identifier'))} />
            </label>
            <label>
              Registered name
              <br />
              <input name="legalName" required maxLength={200} aria-invalid={runProblems.some((p) => p.startsWith('name'))} />
            </label>
            {runProblems.length ? (
              <ul role="alert">
                {runProblems.map((p) => (
                  <li key={p} className="tag red">
                    {runProblemWords(p)}
                  </li>
                ))}
              </ul>
            ) : null}
            <button type="submit">Run checks</button>
          </form>
        </div>
      ) : null}

      {k.pendingApproval ? (
        <div className="card" data-testid="kyb-pending">
          <h2>Waiting for a second reviewer</h2>
          <p>
            {STATUS_WORDS[k.pendingApproval.outcome]} at {k.pendingApproval.risk ?? 'high'} risk, proposed{k.pendingApproval.proposedByMe ? ' by you' : ''}.
          </p>
          {canApprove(k, actor, ownApprovalHere()) ? (
            <form method="post" action={action}>
              <input type="hidden" name="action" value="approve" />
              <input type="hidden" name="approvalId" value={k.pendingApproval.id} />
              {k.pendingApproval.proposedByMe ? <p className="muted">{OWN_APPROVAL_WORDS}</p> : null}
              <button type="submit" className="primary">
                Approve
              </button>
            </form>
          ) : (
            <p className="muted">{k.pendingApproval.proposedByMe ? 'You proposed it, so a different compliance member approves it.' : 'Only Zuz compliance approves it.'}</p>
          )}
        </div>
      ) : null}

      <h2>Decide</h2>
      {k.blocking.length ? (
        <div className="card" data-testid="kyb-blocking">
          <p>An approval is refused while these stand:</p>
          <ul>
            {k.blocking.map((code) => (
              <li key={code} className="tag amber">
                {blockingWords(k, code)}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="muted">Nothing blocks an approval.</p>
      )}
      {compliance ? (
        <form method="post" action={action} className="card" aria-label="Decide">
          <input type="hidden" name="action" value="decide" />
          <input type="hidden" name="key" value={randomUUID()} />
          <div className="grid">
            <label>
              Outcome
              <br />
              <select name="status" defaultValue="approved" aria-invalid={problems.includes('status')}>
                {Object.entries(STATUS_WORDS).map(([value, words]) => (
                  <option key={value} value={value}>
                    {words}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Risk (approvals)
              <br />
              <select name="risk" defaultValue="" aria-invalid={problems.includes('risk')}>
                <option value="">—</option>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High: a second reviewer approves</option>
              </select>
            </label>
            <label>
              Reasons, one per line
              <br />
              <textarea name="reasons" rows={3} maxLength={1000} aria-invalid={problems.includes('reasons')} />
              <br />
              <span className="muted">Up to 1 000 characters, one reason per line.</span>
            </label>
          </div>
          {problems.length ? (
            <ul role="alert">
              {problems.map((p) => (
                <li key={p} className="tag red">
                  {decisionProblemWords(p)}
                </li>
              ))}
            </ul>
          ) : null}
          <p>
            <button type="submit" className="primary">
              Decide
            </button>
          </p>
        </form>
      ) : (
        <p className="muted">Only Zuz compliance disposes of hits and decides KYB.</p>
      )}
    </>
  );
}
