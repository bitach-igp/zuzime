// A08 Legal documents (T-1622, REQ-ADM-001, REQ-AUTH-006): the texts in force, the open proposals in full, propose a new version and approve someone else's.
// Two admins publish a text: the proposer is the first approver, a different admin the second. Every text is plain text from staff or counsel: it goes into a
// read-only text box or a text node, never into markup. The list answers up to about 12 MB, so this page is rendered per request and nothing of it is kept.
// The propose form posts multipart/form-data to `/legal/documents`, the one console path the public WAF lets past 8 KB (T-1500).
import { getAdminData } from '../../src/data/index.ts';
import { DOC_LABELS, doneWords, errorWords, fieldWords, LEGAL_LIMITS, loadLegal, problemWords, STATUS_WORDS, type ProposalView } from '../../src/legal/view.ts';
import { LEGAL_DOC_KEYS } from '../../src/data/types.ts';
import { jerusalem } from '../../src/team/audit-view.ts';
import { currentActor } from '../../src/ui/actor.ts';
import { KeepDraft } from './KeepDraft.tsx';
import { ownApprovalHere } from '../../src/ui/own-approval.ts';

const TITLE_MAX = LEGAL_LIMITS.title;
const BODY_MAX = LEGAL_LIMITS.body;
const SUMMARY_MAX = LEGAL_LIMITS.summary;

/** A text, read-only and scrollable: the browser shows it as typed, whatever characters it holds. */
function Text({ label, value, lang, rows }: { label: string; value: string; lang: 'en' | 'he'; rows: number }) {
  return (
    <label>
      {label}
      <br />
      <textarea readOnly rows={rows} defaultValue={value} lang={lang} dir={lang === 'he' ? 'rtl' : 'ltr'} aria-label={label} />
    </label>
  );
}

function Proposal({ p, me }: { p: ProposalView; me: string }) {
  return (
    <div className="card" data-testid={`proposal-${p.id}`}>
      <p>
        <strong>{p.title.en}</strong> <span className="muted">/</span> <span lang="he" dir="rtl">{p.title.he}</span>
      </p>
      <p className="muted">
        <span className="tag amber">{STATUS_WORDS[p.status]}</span> Proposed by {p.requestedBy === me ? 'you' : p.requestedBy} · {p.approvals} of 2 approvals · effective {jerusalem(p.effectiveAt)} Israel time · expires {jerusalem(p.expiresAt)} Israel time ·{' '}
        {p.material ? 'material: members must accept it again' : 'not material'}
      </p>
      {p.changeSummary ? (
        <div className="grid">
          <Text label="Change summary (English)" value={p.changeSummary.en} lang="en" rows={3} />
          <Text label="Change summary (Hebrew)" value={p.changeSummary.he} lang="he" rows={3} />
        </div>
      ) : null}
      <div className="grid">
        <Text label="Text (English)" value={p.body.en} lang="en" rows={12} />
        <Text label="Text (Hebrew)" value={p.body.he} lang="he" rows={12} />
      </div>
      {p.canApprove ? (
        <form method="post" action={`/legal/documents/${encodeURIComponent(p.id)}/approve`} className="inline">
          <button type="submit" className="primary" data-testid={`approve-${p.id}`}>
            Approve and publish
          </button>
        </form>
      ) : null}{' '}
      {p.why ? (
        <span className="muted" data-testid={`approve-off-${p.id}`}>
          {p.why}
        </span>
      ) : null}
    </div>
  );
}

export default async function LegalPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === 'string' ? sp[k] : undefined);
  const actor = await currentActor();
  const loaded = await loadLegal(await getAdminData(), actor, ownApprovalHere());
  if (loaded.kind === 'forbidden' || loaded.kind === 'unavailable') {
    return (
      <>
        <h1>CMS and legal</h1>
        <p className="tag red" role="alert">
          {loaded.copy}
        </p>
      </>
    );
  }
  const error = (one('error') === 'INVALID' ? fieldWords(one('field')) : undefined) ?? errorWords(one('error'));
  const done = doneWords(one('done'));
  const problems = (one('problem') ?? '').split(',').map(problemWords).filter((p) => p !== undefined);
  return (
    <>
      <h1>CMS and legal</h1>
      <p className="muted">Legal texts are plain text. A new version takes two admins: one proposes, a different admin reads the whole text and approves it, and it publishes on its effective date. A proposal nobody approves expires after seven days.</p>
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

      {loaded.documents.map((d) => (
        <section key={d.docKey} data-testid={`document-${d.docKey}`}>
          <h2>{d.label}</h2>
          <p className="muted">{d.inForce ? `In force: version ${d.inForce.version}, ${d.inForce.title.en}, effective ${jerusalem(d.inForce.effectiveAt)} Israel time` : 'No version published yet.'}</p>
          {d.proposals.length === 0 ? <p className="muted">No open proposal.</p> : d.proposals.map((p) => <Proposal key={p.id} p={p} me={actor.subject} />)}
        </section>
      ))}

      <h2>Propose a new version</h2>
      <form method="post" action="/legal/documents" encType="multipart/form-data" className="card" aria-label="Propose a legal text">
        <KeepDraft />
        {problems.length ? (
          <ul role="alert">
            {problems.map((p) => (
              <li key={p} className="tag red">
                {p}
              </li>
            ))}
          </ul>
        ) : null}
        <label>
          Document
          <br />
          <select name="docKey" required>
            {LEGAL_DOC_KEYS.map((k) => (
              <option key={k} value={k}>
                {DOC_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        <div className="grid">
          <label>
            Title (English)
            <br />
            <input name="titleEn" maxLength={TITLE_MAX} required />
          </label>
          <label>
            Title (Hebrew)
            <br />
            <input name="titleHe" maxLength={TITLE_MAX} required lang="he" dir="rtl" />
          </label>
        </div>
        <div className="grid">
          <label>
            Text (English)
            <br />
            <textarea name="bodyEn" rows={12} maxLength={BODY_MAX} required />
          </label>
          <label>
            Text (Hebrew)
            <br />
            <textarea name="bodyHe" rows={12} maxLength={BODY_MAX} required lang="he" dir="rtl" />
          </label>
        </div>
        <div className="grid">
          <label>
            Change summary (English, optional)
            <br />
            <textarea name="summaryEn" rows={3} maxLength={SUMMARY_MAX} />
          </label>
          <label>
            Change summary (Hebrew, optional)
            <br />
            <textarea name="summaryHe" rows={3} maxLength={SUMMARY_MAX} lang="he" dir="rtl" />
          </label>
        </div>
        <div className="grid">
          <label>
            Effective date (Israel time)
            <br />
            <input name="effectiveDate" type="date" required />
          </label>
          <label>
            Effective time (Israel time)
            <br />
            <input name="effectiveTime" type="time" required />
          </label>
        </div>
        <p>
          <label>
            <input type="checkbox" name="material" value="yes" /> A material change: members must accept it again
          </label>
        </p>
        <p>
          <button type="submit" className="primary">
            Propose
          </button>{' '}
          <span className="muted">You are the first approver. Plain text only; the texts are not formatted.</span>
        </p>
      </form>
    </>
  );
}
