import { Bilingual } from '../bilingual.tsx';
import { COPY } from '../../src/copy.ts';
import { legalDocuments, publishedDocKeys } from '../../src/legal.ts';
import { loadBuildConfig } from '../../src/site-config.ts';

export const metadata = { title: 'Legal · Zuz' };

export default async function LegalIndex() {
  const docs = await legalDocuments(loadBuildConfig(process.env).legalApiUrl);
  return (
    <Bilingual
      as="section"
      render={(lang) => (
        <>
          <h1>{COPY[lang].legal}</h1>
          <p>{COPY[lang].legalIntro}</p>
          <ul>
            {/* Only the kinds with a published version have a page (T-1697): the index never links one that was left out. */}
            {publishedDocKeys(docs).map((k) => (
              <li key={k}>
                {/* The same URL the app links: /legal/<docKey>?lang=<locale> (apps/mobile/src/consent.ts). */}
                <a href={`/legal/${k}?lang=${lang}`}>{docs[k]?.title[lang]}</a>
              </li>
            ))}
          </ul>
        </>
      )}
    />
  );
}
