// The page the store listing links for closing an account (T-1697): how to do it in the app, one neutral sentence about what closing
// means for access, and the contact the site already has. Static and bilingual like the support page. It states nothing about a member's
// data: that is the slot in copy.ts, empty until its own card fills it.
import { Bilingual } from '../bilingual.tsx';
import { COPY, DELETE_ACCOUNT_DATA_SLOT } from '../../src/copy.ts';
import { SUPPORT_EMAIL } from '../../src/site-config.ts';

export const metadata = { title: 'Close your account · Zuz' };

export default function DeleteAccount() {
  return (
    <Bilingual
      as="section"
      render={(lang) => (
        <>
          <h1>{COPY[lang].deleteTitle}</h1>
          <p>{COPY[lang].deleteIntro}</p>
          <h2>{COPY[lang].deleteStepsTitle}</h2>
          <ol>
            <li>{COPY[lang].deleteStep1}</li>
            <li>{COPY[lang].deleteStep2}</li>
          </ol>
          <p>{COPY[lang].deleteEnds}</p>
          {DELETE_ACCOUNT_DATA_SLOT[lang] === '' ? null : <p>{DELETE_ACCOUNT_DATA_SLOT[lang]}</p>}
          <p>
            {COPY[lang].deleteHelp} <a href="/support">{COPY[lang].support}</a>
          </p>
          <p>
            <a className="button" href={`mailto:${SUPPORT_EMAIL}`}>
              {SUPPORT_EMAIL}
            </a>
          </p>
        </>
      )}
    />
  );
}
