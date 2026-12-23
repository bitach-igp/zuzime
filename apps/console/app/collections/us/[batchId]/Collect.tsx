'use client';
// The contacts of a batch's funders and the payment pages they get (T-1813). The decisions live in src/us-collect.ts. The contacts and the
// pages are in this component's state and nowhere else: they go with the component and with the page being left. The fields have no name, are
// in no form element and are not for the browser to remember.
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { fmt } from '../../../../src/allowances.ts';
import { t, type Locale } from '../../../../src/i18n.ts';
import { httpsUrl, noteOf, submitCollect, type CollectDeps, type Contact, type OwedFee, type Page, type Problems } from '../../../../src/us-collect.ts';
import type { Kept } from '../../../../src/webhooks.ts';
import { collectInUs } from '../../actions.ts';

const deps: CollectDeps = { collect: collectInUs, newKey: () => crypto.randomUUID() };
const BLANK: Contact = { name: '', email: '', mobile: '' };
const FIELDS = [['name', 'text'], ['email', 'email'], ['mobile', 'tel']] as const;

export function Collect({ locale, batchId, rows }: { locale: Locale; batchId: string; rows: readonly OwedFee[] }) {
  const [contacts, setContacts] = useState<Record<string, Contact>>({});
  const [pages, setPages] = useState<Record<string, Page>>({});
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<Problems | undefined>();
  const [note, setNote] = useState<{ text: string; error: boolean } | undefined>();
  const [copied, setCopied] = useState<{ id: string; ok: boolean } | undefined>();
  const kept = useRef<Kept>(new Map());
  useEffect(() => {
    // A page kept for the back button must not come back with a contact on it.
    const leave = () => {
      kept.current.clear();
      flushSync(() => {
        setContacts({});
        setPages({});
      });
    };
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, []);

  const submit = async () => {
    setBusy(true);
    setProblems(undefined);
    setNote(undefined);
    const a = await submitCollect(deps, batchId, rows.map((r) => ({ feeItemId: r.feeItemId, ...(contacts[r.feeItemId] ?? BLANK) })), kept.current);
    setBusy(false);
    if (a.kind === 'invalid') return setProblems(a);
    if (a.kind === 'done') {
      setPages((p) => ({ ...p, ...Object.fromEntries(a.pages.map((x) => [x.feeItemId, x])) }));
      return setNote({ text: t('usCollect.done', locale), error: false });
    }
    const n = noteOf(a, rows);
    setNote({ text: t(n.key, locale, n.vars), error: true });
  };
  const copy = async (id: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied({ id, ok: true });
    } catch {
      setCopied({ id, ok: false });
    }
  };
  const pageOf = (page: Page) => {
    const url = httpsUrl(page.paymentUrl);
    return (
      <div>
        {page.status === 'paid' ? <p>{t('usCollect.page.paid', locale)}</p> : null}
        {url ? (
          <p>
            {t('usCollect.page', locale)}{' '}
            <a href={url} target="_blank" rel="noopener noreferrer" dir="ltr" style={{ overflowWrap: 'anywhere' }} data-testid={`us-page-${page.feeItemId}`}>{url}</a>{' '}
            <button type="button" onClick={() => void copy(page.feeItemId, url)} data-testid={`us-copy-${page.feeItemId}`}>{t('usCollect.page.copy', locale)}</button>{' '}
            {copied?.id === page.feeItemId ? <span role="status">{t(copied.ok ? 'usCollect.page.copied' : 'usCollect.page.copyFailed', locale)}</span> : null}
          </p>
        ) : <p role="alert" className="error" data-testid={`us-page-bad-${page.feeItemId}`}>{t('usCollect.page.bad', locale)}</p>}
      </div>
    );
  };

  return (
    <>
      <p className="muted">{t('usCollect.intro', locale)}</p>
      <p className="muted">{t('usCollect.privacy', locale)}</p>
      {rows.map(({ feeItemId: id, ...r }) => {
        const problem = problems?.rows[id];
        const page = pages[id];
        return (
          <fieldset key={id} className="card" disabled={busy} data-testid={`us-row-${id}`}>
            <legend><bdi>{r.memberName}</bdi> · <bdi>{r.description}</bdi> · {fmt(r.amount, locale)}</legend>
            {r.usCollection || page ? <p className="muted" data-testid={`us-made-${id}`}>{t('usCollect.made', locale)}</p> : null}
            <div className="row">
              {FIELDS.map(([field, type]) => (
                <label key={field}>
                  {t(`usCollect.${field}`, locale)}
                  <br />
                  <input
                    type="text"
                    inputMode={type}
                    dir={field === 'name' ? 'auto' : 'ltr'}
                    autoComplete="off"
                    value={contacts[id]?.[field] ?? ''}
                    aria-invalid={problem === field || (problem === 'half' && !contacts[id]?.[field].trim())}
                    onChange={(e) => {
                      const value = e.target.value;
                      setContacts((c) => ({ ...c, [id]: { ...(c[id] ?? BLANK), [field]: value } }));
                    }}
                    data-testid={`us-${field}-${id}`}
                  />
                </label>
              ))}
            </div>
            {problem ? <p role="alert" className="error" data-testid={`us-problem-${id}`}>{t(`usCollect.problem.${problem}`, locale)}</p> : null}
            {page ? pageOf(page) : null}
          </fieldset>
        );
      })}
      <button className="primary" type="button" disabled={busy} onClick={() => void submit()} data-testid="us-submit">{t(busy ? 'usCollect.sending' : 'usCollect.submit', locale)}</button>
      {problems ? <p role="alert" className="error" data-testid="us-problems">{t(`usCollect.problem.${problems.list ?? 'rows'}`, locale, { count: problems.count })}</p> : null}
      {note ? <p role={note.error ? 'alert' : 'status'} className={note.error ? 'error' : 'muted'} data-testid="us-note">{note.text}</p> : null}
    </>
  );
}
