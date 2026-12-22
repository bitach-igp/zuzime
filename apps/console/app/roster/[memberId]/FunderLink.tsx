'use client';
// I06's "Parent's sign-up link" card (T-1376, T-1807): send, cancel once a link is open, one line for the answer. The decisions live in src/funder-link.ts.
import { useState } from 'react';
import { afterCancel, afterSend, answerOfSend, lineOf, NO_LINK, pressFor, settled, type FunderLinkAnswer, type Press } from '../../../src/funder-link.ts';
import { t, type Locale } from '../../../src/i18n.ts';
import { cancelFunderLink, sendFunderLink } from './actions.ts';

export function FunderLink({ locale, memberId }: { locale: Locale; memberId: string }) {
  const [press, setPress] = useState<Press | undefined>();
  const [answer, setAnswer] = useState<FunderLinkAnswer | undefined>();
  const [link, setLink] = useState(NO_LINK);
  const [busy, setBusy] = useState<'send' | 'cancel' | undefined>();
  if (answer?.kind === 'hidden') return null;
  const line = answer ? lineOf(answer, locale) : undefined;
  const send = async () => {
    const p = pressFor(press, memberId, () => crypto.randomUUID());
    setPress(p);
    setBusy('send');
    const a = await answerOfSend(() => sendFunderLink(memberId, p.key));
    setBusy(undefined);
    setAnswer(a);
    setLink(afterSend(link, a));
    if (settled(a)) setPress(undefined);
  };
  const cancel = async () => {
    setBusy('cancel');
    const a = await answerOfSend(() => cancelFunderLink(memberId));
    setBusy(undefined);
    const next = afterCancel(link, a);
    setAnswer(next.answer);
    setLink(next.state);
    setPress(undefined); // A replay of a key kept from before the cancel would answer `sent` and send nothing.
  };
  return (
    <div className="card" data-testid="student-funder-link">
      <h2>{t('funderLink.title', locale)}</h2>
      <button type="button" onClick={send} disabled={busy !== undefined} data-testid="funder-link-send">
        {busy === 'send' ? t('funderLink.sending', locale) : t('funderLink.send', locale)}
      </button>
      {link.open ? (
        <button type="button" onClick={cancel} disabled={busy !== undefined} data-testid="funder-link-cancel">
          {busy === 'cancel' ? t('funderLink.cancelling', locale) : t('funderLink.cancel', locale)}
        </button>
      ) : null}
      {line ? (
        <p role={line.error ? 'alert' : 'status'} className={line.error ? 'error' : undefined} data-testid="funder-link-line">{line.text}</p>
      ) : null}
    </div>
  );
}
