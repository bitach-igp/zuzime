// The https return address of a browser sign-in (T-2128, REQ-AUTH-004), /auth/social. A phone with the app opens the app for this address;
// this page is for a phone where the app did not take the link. Static and bilingual. The address can carry a one-time code, so the page
// reads nothing from it, adds no script of its own, sends no referrer and is not indexed.
import { Bilingual } from '../../bilingual.tsx';
import { COPY } from '../../../src/copy.ts';

export const metadata = { title: 'Return to the app · Zuz', robots: { index: false, follow: false }, referrer: 'no-referrer' as const };

export default function SocialReturnPage() {
  return (
    <Bilingual
      as="section"
      render={(lang) => (
        <>
          <h1>{COPY[lang].socialTitle}</h1>
          <p>{COPY[lang].socialBody}</p>
        </>
      )}
    />
  );
}
