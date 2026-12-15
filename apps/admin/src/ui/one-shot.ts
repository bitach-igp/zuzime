// What a route handler answers when its result must be shown once and never again (T-1496: the invite code an approve issues). Client-safe:
// the step-up prompt (app/StepUpPrompt.tsx) and the page's one-shot display (app/team/InviteCode.tsx) both import it.
// The result travels in the body of the POST's own answer, in memory only: never in a URL, a cookie, a log line or a redirect.
export const ONE_SHOT_HEADER = 'x-zuz-one-shot';
export const ONE_SHOT_EVENT = 'zuz:one-shot';
export const ONE_SHOT_LOST_COPY = 'The answer could not be read, so the code was not shown. Propose a re-enrolment to issue a new one.';

/** The invite code, as the approve answers it to the page. */
export interface InviteCodeShown {
  kind: 'invite-code';
  code: string;
  /** How long it works: 72 hours for an invite, 24 for a re-enrolment. */
  hours: number;
  change: 'invite' | 'reenrol';
}

export const isInviteCodeShown = (v: unknown): v is InviteCodeShown => {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return o['kind'] === 'invite-code' && typeof o['code'] === 'string' && o['code'] !== '' && typeof o['hours'] === 'number' && (o['change'] === 'invite' || o['change'] === 'reenrol');
};
