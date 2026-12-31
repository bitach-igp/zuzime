// The join page (T-2079, REQ-INS-031), /welcome#<token>: a person an organization added confirms a phone and gives five details, with no
// app. A static page: both languages, six steps (`data-join`), all hidden, and one line that asks for JavaScript. The script that runs the
// steps (`public/welcome.js`, T-2080) hides that line and shows one step at a time; every text it needs is in the markup (`data-text`,
// `data-*` of the status line), so it holds none. Nothing here sends anything: the forms have no address, `method="dialog"` does nothing outside a dialog, and
// the typed fields have no name, so a stray Enter cannot put a detail in an address. No page links here, and it is not indexed.
// The site's policy blocks Next's inline bootstrap, so React does not run here. Where it does (a local server without the policy), a text
// the script changed first would make React build the page again without the script's listeners: hence `suppressHydrationWarning`.
import type { InputHTMLAttributes } from 'react';
import { Bilingual } from '../bilingual.tsx';
import type { Lang } from '../../src/copy.ts';
import { JOIN_COPY, type JoinCopy, type JoinNoticeVersion } from '../../src/join-copy.ts';
import { loadBuildConfig } from '../../src/site-config.ts';

export const metadata = { title: 'Join · Zuz', robots: { index: false, follow: false }, referrer: 'no-referrer' as const };

/** The place of a field's error: empty until the script writes `data-text` there, which a screen reader then reads out. */
function FieldError({ id, field, text }: { id: string; field: string; text: string }) {
  return <p id={id} className="field-error" role="alert" data-join-error={field} data-text={text} />;
}

interface FieldProps {
  lang: Lang;
  field: string;
  label: string;
  error: string;
  hint?: string;
  input: InputHTMLAttributes<HTMLInputElement>;
}

function Field({ lang, field, label, error, hint, input }: FieldProps) {
  const id = `${lang}-${field}`;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {hint ? (
        <p id={`${id}-hint`} className="muted">
          {hint}
        </p>
      ) : null}
      <input id={id} data-join-field={field} aria-describedby={hint ? `${id}-hint ${id}-error` : `${id}-error`} required {...input} />
      <FieldError id={`${id}-error`} field={field} text={error} />
    </div>
  );
}

function Categories({ lang, copy }: { lang: Lang; copy: JoinCopy }) {
  const id = `${lang}-category`;
  return (
    <fieldset className="field" data-join-field="category" aria-describedby={`${id}-error`}>
      <legend>{copy.category}</legend>
      <div className="choices">
        {Object.entries(copy.categories).map(([value, label]) => (
          <label key={value} className="choice">
            <input type="radio" name={id} value={value} />
            <span>{label}</span>
          </label>
        ))}
      </div>
      <FieldError id={`${id}-error`} field="category" text={copy.categoryError} />
    </fieldset>
  );
}

function Steps({ lang, notice }: { lang: Lang; notice: JoinNoticeVersion }) {
  const c = JOIN_COPY[lang];
  return (
    <>
      <h1>{c.title}</h1>
      <p data-join-noscript>{c.noScript}</p>

      <div data-join="phone" hidden>
        <p>
          {c.invitedBy}{' '}
          <strong>
            <bdi data-join-institution suppressHydrationWarning>{c.institution}</bdi>
          </strong>
        </p>
        <h2>{c.phoneTitle}</h2>
        <form method="dialog" noValidate>
          <Field lang={lang} field="phone" label={c.phoneLabel} hint={c.phoneHint} error={c.phoneError} input={{ type: 'tel', autoComplete: 'tel', dir: 'ltr' }} />
          <button className="submit">{c.phoneButton}</button>
        </form>
      </div>

      <div data-join="code" hidden>
        <h2>{c.codeTitle}</h2>
        <p>
          {c.codeSentTo} <bdi dir="ltr" data-join-phone />
        </p>
        <form method="dialog" noValidate>
          <Field lang={lang} field="code" label={c.codeLabel} hint={c.codeHint} error={c.codeError} input={{ type: 'text', inputMode: 'numeric', autoComplete: 'one-time-code', maxLength: 6, dir: 'ltr' }} />
          <button className="submit">{c.codeButton}</button>
        </form>
        <p className="muted" role="status" data-join-sent data-text={c.codeResent} />
        <p className="choices">
          <button type="button" className="button" data-join-act="resend">
            {c.codeResend}
          </button>
          <button type="button" className="button" data-join-act="change">
            {c.codeChange}
          </button>
        </p>
      </div>

      <div data-join="details" hidden>
        <h2>{c.detailsTitle}</h2>
        <form method="dialog" noValidate>
          <Field lang={lang} field="firstName" label={c.firstName} error={c.firstNameError} input={{ type: 'text', autoComplete: 'given-name', maxLength: 80 }} />
          <Field lang={lang} field="lastName" label={c.lastName} error={c.lastNameError} input={{ type: 'text', autoComplete: 'family-name', maxLength: 80 }} />
          <Field lang={lang} field="email" label={c.email} error={c.emailError} input={{ type: 'email', autoComplete: 'email', maxLength: 254, dir: 'ltr' }} />
          <Field lang={lang} field="dateOfBirth" label={c.dateOfBirth} error={c.dateOfBirthError} input={{ type: 'date', autoComplete: 'bday', min: '1900-01-01' }} />
          <Categories lang={lang} copy={c} />
          <p>
            <a href={`/legal/privacy?lang=${lang}`} target="_blank" rel="noopener noreferrer">
              {c.privacy}
            </a>
          </p>
          <button className="submit">{c.detailsButton}</button>
        </form>
      </div>

      <div data-join="partner" hidden>
        <h2>{c.partnerTitle}</h2>
        {/* The place for the banking partner's own terms and disclosures: no text of ours stands in for them. */}
        <p className="muted">{c.partnerTerms}</p>
        <div className="notice" data-notice={notice}>
          {notice === 'partner-email-v1' ? <p>{c.noticeEmail}</p> : null}
          <p>{c.noticeFunds}</p>
        </div>
        <form method="dialog">
          <button className="submit">{c.partnerButton}</button>
        </form>
      </div>

      <div data-join="done" hidden>
        <h2>{c.doneTitle}</h2>
        <p>{c.doneBody}</p>
        {/* No store link: the site's config has no store address yet. */}
        <p>{c.doneNext}</p>
      </div>

      <div data-join="gone" hidden>
        <h2>{c.goneTitle}</h2>
        <p data-join-gone="invalid">{c.goneBody}</p>
        <p data-join-gone="reopen" hidden>
          {c.goneReopen}
        </p>
        <p data-join-gone="unsure" hidden>
          {c.goneUnsure}
        </p>
      </div>

      <p className="muted" data-join-opening hidden>
        {c.opening}
      </p>

      {/* Under the step's button, and outside the steps, so a message stays when the step changes. */}
      <p
        className="field-error"
        role="alert"
        suppressHydrationWarning
        data-join-status
        data-busy={c.busy}
        data-busy-code={c.busyCode}
        data-busy-verify={c.busyVerify}
        data-spent={c.spent}
        data-unsupported={c.unsupported}
        data-offline={c.offline}
        data-server={c.server}
        data-ended={c.ended}
        data-minimum-age={c.minimumAge}
      />
    </>
  );
}

export default function JoinPage() {
  const { legalApiUrl: api, joinNotice } = loadBuildConfig(process.env);
  return (
    <div id="join" className="join" data-api={api}>
      <img className="join-logo" src="/welcome-logo.png" alt="Zuz" width={480} height={288} />
      <Bilingual as="section" render={(lang) => <Steps lang={lang} notice={joinNotice} />} />
      <script src="/welcome.js" defer />
    </div>
  );
}
