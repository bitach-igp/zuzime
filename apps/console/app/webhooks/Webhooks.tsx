'use client';
// The endpoints, and for an admin the add, rotate and delete forms (T-1827). The decisions live in src/webhooks.ts. A signing secret is in
// this component's state and nowhere else: it goes with "I saved it", with the page being hidden and with the component. The list is read
// again only once no secret is on screen, and while one is, nothing that would replace it can be pressed.
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { intlLocale, t, type Locale } from '../../src/i18n.ts';
import { removeFlow } from '../../src/team.ts';
import { EVENT_TYPES, isRepeat, noteOf, PREVIOUS_SECRET_MS, submitCreate, submitDelete, submitRotate, type Act, type Answer, type DraftProblem, type Endpoint, type EventType, type Issued, type Kept, type Note, type WebhookDeps } from '../../src/webhooks.ts';
import * as actions from './actions.ts';

const deps: WebhookDeps = { create: actions.createWebhook, rotate: actions.rotateWebhook, remove: actions.deleteWebhook, newKey: () => crypto.randomUUID() };

const ADD = 'add';

export function Endpoints({ locale, admin, endpoints }: { locale: Locale; admin: boolean; endpoints: readonly Endpoint[] | undefined }) {
  const router = useRouter();
  const [url, setUrl] = useState('');
  const [types, setTypes] = useState<readonly EventType[]>([]);
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<Issued | undefined>();
  const [copied, setCopied] = useState<boolean | undefined>();
  const [problems, setProblems] = useState<DraftProblem[]>([]);
  const [said, setSaid] = useState<(Note & { at: string }) | undefined>();
  // What waits for its confirmation. `repeat`: the rotate repeats an unconfirmed one; `until`: when the current secret would stop
  // verifying if rotated now.
  const [armed, setArmed] = useState<{ id: string; act: 'rotate' | 'delete'; repeat: boolean; until: string } | undefined>();
  const kept = useRef<Kept>(new Map());
  useEffect(() => {
    // A page kept for the back button must not come back with the secret on it.
    const leave = () => flushSync(() => setIssued(undefined));
    window.addEventListener('pagehide', leave);
    return () => window.removeEventListener('pagehide', leave);
  }, []);
  const locked = busy || issued !== undefined;

  const settle = <T,>(act: Act, at: string, a: Answer<T>, done: (value: T) => void) => {
    if (a.kind === 'done') done(a.value);
    else {
      setSaid({ ...noteOf(act, a), at });
      // The change may have been made, or the endpoint is gone: show what the list holds now.
      if (a.kind === 'unknown' || a.code === 'NOT_FOUND') router.refresh();
    }
  };
  const run = async <T,>(act: Act, at: string, call: () => Promise<Answer<T>>, done: (value: T) => void) => {
    setBusy(true);
    setSaid(undefined);
    const a = await call();
    setBusy(false);
    settle(act, at, a, done);
  };
  const show = (value: Issued) => {
    setCopied(undefined);
    setIssued(value);
  };
  const add = async () => {
    setProblems([]);
    setSaid(undefined);
    setBusy(true);
    const a = await submitCreate(deps, { url, eventTypes: types }, kept.current);
    setBusy(false);
    if (a.kind === 'invalid') setProblems(a.problems);
    else
      settle('create', ADD, a, (value) => {
        setUrl('');
        setTypes([]);
        show(value);
      });
  };
  const confirm = (act: 'rotate' | 'delete', endpoint: Endpoint, click: 'remove' | 'confirm' | 'cancel') => {
    const id = endpoint.endpointId;
    const next = removeFlow(armed?.id === id && armed.act === act ? 'armed' : 'idle', click);
    if (next !== 'go') {
      setArmed(next === 'armed' ? { id, act, repeat: isRepeat(kept.current, id), until: new Date(Date.now() + PREVIOUS_SECRET_MS).toISOString() } : undefined);
      return;
    }
    setArmed(undefined);
    if (act === 'rotate') void run('rotate', id, () => submitRotate(deps, id, kept.current), show);
    else void run('delete', id, () => submitDelete(deps, endpoint, kept.current), () => router.refresh());
  };
  const copy = async (secret: string) => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const when = (iso: string) => new Date(iso).toLocaleString(intlLocale(locale), { timeZone: 'Asia/Jerusalem', dateStyle: 'medium', timeStyle: 'short' });
  const note = (at: string, testid: string) =>
    said?.at === at && !(at === ADD && said.key === 'webhooks.invalid') ? <p role="alert" className="error" data-testid={testid}>{t(said.key, locale)}</p> : null;

  return (
    <>
      {issued ? (
        <div className="card" role="status" data-testid="webhook-issued">
          <strong>{t('webhooks.secret.title', locale)}</strong>
          <div><bdi dir="ltr" style={{ overflowWrap: 'anywhere' }}>{issued.url}</bdi></div>
          <p><code dir="ltr" style={{ overflowWrap: 'anywhere' }} data-testid="webhook-secret">{issued.secret}</code></p>
          <p>{t('webhooks.secret.once', locale)}</p>
          {issued.earlier ? <p data-testid="webhook-earlier">{t('webhooks.secret.earlier', locale)}</p> : null}
          {issued.previousUntil ? <p data-testid="webhook-previous">{t('webhooks.secret.previous', locale, { time: when(issued.previousUntil) })}</p> : null}
          <div className="row">
            <button type="button" onClick={() => void copy(issued.secret)} data-testid="webhook-copy">{t('webhooks.secret.copy', locale)}</button>
            <button className="primary" type="button" onClick={() => { setIssued(undefined); router.refresh(); }} data-testid="webhook-secret-done">{t('webhooks.secret.done', locale)}</button>
          </div>
          {copied === undefined ? null : <p>{t(copied ? 'webhooks.secret.copied' : 'webhooks.secret.copyFailed', locale)}</p>}
        </div>
      ) : null}
      {admin ? (
        <div className="card">
          <h2>{t('webhooks.add.title', locale)}</h2>
          <label style={{ display: 'block', marginBottom: 8 }}>
            {t('webhooks.url', locale)}
            <br />
            <input type="text" inputMode="url" dir="ltr" autoComplete="off" value={url} disabled={locked} onChange={(e) => setUrl(e.target.value)} data-testid="webhook-url" style={{ width: '100%', padding: 6 }} />
          </label>
          {problems.filter((p) => p !== 'types').map((p) => <p key={p} role="alert" className="error" data-testid="webhook-url-problem">{t(`webhooks.problem.${p}`, locale)}</p>)}
          {said?.at === ADD && said.key === 'webhooks.invalid' ? (
            <p role="alert" className="error" data-testid="webhook-url-problem">
              {t(said.key, locale)} {said.reason ? <bdi dir="ltr">{said.reason}</bdi> : null}
            </p>
          ) : null}
          <fieldset disabled={locked}>
            <legend>{t('webhooks.types', locale)}</legend>
            {EVENT_TYPES.map((type) => (
              <label key={type} style={{ display: 'block' }}>
                <input type="checkbox" checked={types.includes(type)} onChange={(e) => setTypes(e.target.checked ? [...types, type] : types.filter((x) => x !== type))} data-testid={`webhook-type-${type}`} /> <bdi dir="ltr">{type}</bdi>
              </label>
            ))}
          </fieldset>
          {problems.includes('types') ? <p role="alert" className="error" data-testid="webhook-types-problem">{t('webhooks.problem.types', locale)}</p> : null}
          <button className="primary" type="button" disabled={locked} onClick={() => void add()} data-testid="webhook-add">{t('webhooks.add.submit', locale)}</button>
          {note(ADD, 'webhook-add-note')}
        </div>
      ) : null}
      <h2>{t('webhooks.endpoints', locale)}</h2>
      {!endpoints ? <p role="status" data-testid="webhooks-unavailable">{t('webhooks.unavailable', locale)}</p> : null}
      {endpoints?.length === 0 ? <p className="muted">{t('webhooks.none', locale)}</p> : null}
      {/* A note about an endpoint that has left the list stays on screen. */}
      {said && said.at !== ADD && !endpoints?.some((e) => e.endpointId === said.at) ? note(said.at, 'webhook-gone-note') : null}
      {endpoints?.map((e) => (
        <div className="card" key={e.endpointId} data-testid={`webhook-${e.endpointId}`}>
          <div><bdi dir="ltr" style={{ overflowWrap: 'anywhere' }}>{e.url}</bdi></div>
          <div>{e.eventTypes.map((type) => <span key={type}><bdi dir="ltr">{type}</bdi>{' '}</span>)}</div>
          <div className="muted">
            {t('webhooks.created', locale, { time: when(e.createdAt) })}
            {e.rotatedAt ? <> · {t('webhooks.rotated', locale, { time: when(e.rotatedAt) })}</> : null}
          </div>
          {admin ? (
            <div className="row">
              {armed?.id === e.endpointId && armed.act === 'rotate' ? (
                <>
                  <span role="status" className="muted" data-testid={`webhook-rotate-ask-${e.endpointId}`}>{armed.repeat ? t('webhooks.rotate.again', locale) : t('webhooks.rotate.confirm', locale, { time: when(armed.until) })}</span>
                  <button className="primary" type="button" disabled={locked} onClick={() => confirm('rotate', e, 'confirm')} data-testid={`webhook-rotate-yes-${e.endpointId}`}>{t(armed.repeat ? 'webhooks.rotate.again.yes' : 'webhooks.rotate.yes', locale)}</button>
                  <button type="button" disabled={locked} onClick={() => confirm('rotate', e, 'cancel')} data-testid={`webhook-rotate-no-${e.endpointId}`}>{t(armed.repeat ? 'webhooks.rotate.again.no' : 'webhooks.rotate.no', locale)}</button>
                </>
              ) : (
                <button type="button" disabled={locked} onClick={() => confirm('rotate', e, 'remove')} data-testid={`webhook-rotate-${e.endpointId}`}>{t('webhooks.rotate', locale)}</button>
              )}
              {armed?.id === e.endpointId && armed.act === 'delete' ? (
                <>
                  <span role="status" className="muted">{t('webhooks.delete.confirm', locale)}</span>
                  <button className="primary" type="button" disabled={locked} onClick={() => confirm('delete', e, 'confirm')} data-testid={`webhook-confirm-${e.endpointId}`}>{t('webhooks.delete.yes', locale)}</button>
                  <button type="button" disabled={locked} onClick={() => confirm('delete', e, 'cancel')} data-testid={`webhook-keep-${e.endpointId}`}>{t('webhooks.delete.no', locale)}</button>
                </>
              ) : (
                <button type="button" disabled={locked} onClick={() => confirm('delete', e, 'remove')} data-testid={`webhook-delete-${e.endpointId}`}>{t('webhooks.delete', locale)}</button>
              )}
            </div>
          ) : null}
          {note(e.endpointId, `webhook-note-${e.endpointId}`)}
        </div>
      ))}
    </>
  );
}
