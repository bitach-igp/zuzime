'use client';
// One name, then the link to copy (T-2081). The decisions live in src/join.ts. The link is in this component's state and nowhere else: it
// goes with the next person, with the page being hidden and with the component. Staff send it themselves; nothing here opens a chat.
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { t, type Locale } from '../../../src/i18n.ts';
import { endOf, lineOf, submitName, type Answer } from '../../../src/join.ts';
import type { Kept } from '../../../src/keyed.ts';
import { addBeneficiary } from './actions.ts';

export function AddBeneficiary({ locale }: { locale: Locale }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<Answer | undefined>();
  const [copied, setCopied] = useState<boolean | undefined>();
  const kept = useRef<Kept>(new Map());
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // A page kept for the back button must not come back with the link on it.
    const leave = () => flushSync(() => setAnswer(undefined));
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, []);

  const add = async () => {
    if (busy) return;
    setBusy(true);
    setAnswer(undefined);
    setCopied(undefined);
    const a = await submitName(kept.current, name, () => crypto.randomUUID(), addBeneficiary);
    if (a.kind === 'link' || a.kind === 'added') setName('');
    setAnswer(a);
    setBusy(false);
  };
  const copy = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      field.current?.focus();
      field.current?.select();
      setCopied(false);
    }
  };

  if (answer?.kind === 'link') {
    return (
      <div className="card" data-testid="join-made">
        <p role="status">{t('join.added.link', locale)} <bdi>{answer.name}</bdi></p>
        <label style={{ display: 'block' }}>
          {t('join.link', locale)}
          <br />
          <input ref={field} type="text" dir="ltr" readOnly autoComplete="off" value={answer.url} data-testid="join-link" style={{ width: '100%' }} />
        </label>
        <p data-testid="join-until">{t('join.until', locale, { time: endOf(answer.expiresAt, locale) })}</p>
        <p data-testid="join-send">{t('join.send', locale)}</p>
        <div className="row">
          <button className="primary" type="button" onClick={() => void copy(answer.url)} data-testid="join-copy">{t('join.copy', locale)}</button>
          <button type="button" onClick={() => setAnswer(undefined)} data-testid="join-next">{t('join.next', locale)}</button>
        </div>
        {copied === undefined ? null : <p role={copied ? 'status' : 'alert'} data-testid="join-copy-line">{t(copied ? 'join.copied' : 'join.copyFailed', locale)}</p>}
      </div>
    );
  }
  const line = answer ? lineOf(answer, locale) : undefined;
  return (
    // The field has no `name`: a form sent before the page's script is ready must not put the person's name in the address.
    <form className="card" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <label style={{ display: 'block', marginBottom: 8 }}>
        {t('join.name', locale)}
        <br />
        <input type="text" dir="auto" autoComplete="off" value={name} disabled={busy} onChange={(e) => setName(e.target.value)} data-testid="join-name" />
      </label>
      <button className="primary" type="submit" disabled={busy} data-testid="join-add">{t(busy ? 'join.adding' : 'join.add', locale)}</button>
      {line ? <p role={line.error ? 'alert' : 'status'} className={line.error ? 'error' : undefined} data-testid="join-line">{line.text}</p> : null}
    </form>
  );
}
