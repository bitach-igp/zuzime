// T-1673: whether the shared demo clock has been moved off real time. The admin console signs its own staff sign-in at real time and the
// API checks that assertion at the shared clock, accepting it for 60 seconds, so once a recording has moved the clock (REC-02 five days,
// REC-06 two hours, REC-13 a day) the staff browser can no longer sign in and a later recording must not try.

/** How far the API's clock may run ahead of real time before the console's own sign-in stops working. */
export const CLOCK_SKEW_MS = 60_000;

/** True when the API's clock (the panel's) is more than `CLOCK_SKEW_MS` ahead of `realNow` (milliseconds; the real clock by default). */
export function clockMoved(apiNow: Date, realNow: number = Date.now()): boolean {
  return apiNow.getTime() - realNow > CLOCK_SKEW_MS;
}
