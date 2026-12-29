// Where a provider's payment page sends the payer who did not finish (T-2095, REQ-WAL-002), /payment/not-completed. Static and bilingual. The
// address proves nothing, so the page sends the reader to the app to check before paying again. The address may carry query values; the page
// reads none of them, adds no script of its own, sends no referrer and is not indexed.
import { Bilingual } from '../../bilingual.tsx';
import { COPY } from '../../../src/copy.ts';

export const metadata = { title: 'The payment was not completed · Zuz', robots: { index: false, follow: false }, referrer: 'no-referrer' as const };

export default function PaymentNotCompletedPage() {
  return (
    <Bilingual
      as="section"
      render={(lang) => (
        <>
          <h1>{COPY[lang].payNotCompletedTitle}</h1>
          <p>{COPY[lang].payNotCompletedBody}</p>
        </>
      )}
    />
  );
}
