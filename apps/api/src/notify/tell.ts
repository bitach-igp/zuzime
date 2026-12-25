// What the senders of a payment and a payout share when they tell a member through `NoticeGate` (T-1853, REQ-NOT-001).
import { isUuidShape } from '@zuz/domain';

/** Whether the caller's text may stand in a notice's key, which is stored: these characters only, and a UUID or with a letter in it. */
const keeps = (key: string): boolean => /^[\w:-]{1,200}$/.test(key) && (isUuidShape(key) || /[a-z]/i.test(key));

/**
 * The key of a notice about a transfer: `{idempotency key}:{step}`. That key is the caller's text, so one that `keeps` does not take, digits alone among
 * them, gives its place to the transfer's id. The dot keeps the two forms apart. A replay gets the same key either way.
 */
export const noticeKey = (transfer: { id: string }, idempotencyKey: string, step: string): string => `${keeps(idempotencyKey) ? idempotencyKey : `transfer.${transfer.id}`}:${step}`;

/** A gate that failed is one line with the template: never the member, the amount or the error, whose text can hold an address. Answers "not told". */
export function noticeNotSent(template: string): false {
  console.warn(JSON.stringify({ level: 'warn', event: 'notice_not_sent', template }));
  return false;
}
