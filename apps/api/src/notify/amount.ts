// The amount of money in a notice, as text (T-1848, REQ-NOT-001). The only place a notice turns money into text; `amount-scan.test.ts` holds every sender to it.
import { format, isNegative, type Money } from '@zuz/domain';
import type { NoticeLanguage } from '@zuz/ports';

/** Right-to-left isolate and its end: the amount keeps its order whatever text stands beside it, also when the message starts with a Latin word. */
const RLI = '\u2067';
const PDI = '\u2069';

/** `$1,234.50` in English, `1,234.50 $` inside isolates in Hebrew. A negative amount throws: the template says which way the money went. */
export function noticeAmount(amount: Money, language: NoticeLanguage): string {
  if (isNegative(amount)) throw new Error('The amount of a notice is never negative');
  return language === 'he' ? `${RLI}${format(amount, 'he-IL')}${PDI}` : format(amount, 'en-US');
}
