// What the senders of a payment and a payout share when they tell a member through `NoticeGate` (T-1853, REQ-NOT-001).

/**
 * The key of a notice about a transfer: `{idempotency key}:{step}`. That key is the caller's text, and the gate refuses one that looks like an address, so a
 * key with any other character than these gives its place to the transfer's id. The dot keeps the two forms apart. A replay gets the same key either way.
 */
export const noticeKey = (transfer: { id: string }, idempotencyKey: string, step: string): string => `${/^[\w:-]{1,200}$/.test(idempotencyKey) ? idempotencyKey : `transfer.${transfer.id}`}:${step}`;

/** A gate that failed is one line with the template: never the member, the amount or the error, whose text can hold an address. Answers "not told". */
export function noticeNotSent(template: string): false {
  console.warn(JSON.stringify({ level: 'warn', event: 'notice_not_sent', template }));
  return false;
}
