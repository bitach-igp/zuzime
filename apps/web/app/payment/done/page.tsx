// Where a provider's payment page sends the payer when it is finished (T-2095, REQ-WAL-002), /payment/done. Static and bilingual. Anyone can
// open the address, so the page never says that money arrived: the app shows the payment once it is confirmed. The address may carry query
// values; the page reads none of them, adds no script of its own, sends no referrer and is not indexed.
import { Bilingual } from '../../bilingual.tsx';
import { COPY } from '../../../src/copy.ts';

export const metadata = { title: 'Thank you · Zuz', robots: { index: false, follow: false }, referrer: 'no-referrer' as const };

export default function PaymentDonePage() {
  return (
    <Bilingual
      as="section"
      render={(lang) => (
        <>
          <h1>{COPY[lang].payDoneTitle}</h1>
          <p>{COPY[lang].payDoneBody}</p>
        </>
      )}
    />
  );
}
