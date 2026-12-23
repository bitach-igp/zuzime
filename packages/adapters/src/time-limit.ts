// The time limit of a request to a text, push or mail provider (T-1995, REQ-NOT-001), and to a payment, eSIM, insurance or concierge provider
// (T-2027, REQ-WAL-001, REQ-ESIM-001).
//
// A call that ends at the limit may have reached the provider, so it is answered as a lost connection is, PROVIDER_UNAVAILABLE, and no client
// sends again by itself. What happens next is the caller's: a one-time code is closed and the member asks for another, `NoticeGate` tries a
// stored text again after its wait, and a Stripe load or refund asked again with the same key finds the one that was made.

/**
 * How long one request may take, the reading of its answer included. It is under the ten seconds the API gives its open requests at a
 * shutdown (`DRAIN_MS` in apps/api/src/main.ts), so a call that waits on one provider request can still answer; one that makes several in
 * turn may not.
 */
export const SEND_TIMEOUT_MS = 8_000;

/**
 * How long one request to the payment, eSIM, insurance or concierge provider may take, the reading of its answer included: the limit the bank
 * client has. It is for one request, so a call that makes several in turn may take longer.
 */
export const MONEY_TIMEOUT_MS = 15_000;

/**
 * Runs `call`, and at the limit answers what `atLimit` returns or throws and aborts the signal `call` was given. The answer does not wait
 * for the abort, so a step that has no signal (the AWS SDK finding its credentials) is bounded too. The timer never keeps the process alive.
 */
export function withinLimit<T>(ms: number, call: (signal: AbortSignal) => Promise<T>, atLimit: () => T): Promise<T> {
  const abort = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      // Settled before the abort: what the aborted request then throws changes nothing.
      try {
        resolve(atLimit());
      } catch (e) {
        reject(e);
      }
      abort.abort();
    }, ms);
    timer.unref();
    call(abort.signal).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** The end of an AWS call at the limit. The adapters read only the `name` of an error, and put it in their own. */
export function awsTimeout(): never {
  throw Object.assign(new Error('timeout'), { name: 'timeout' });
}
