// POST and DELETE /me/push-token (T-1257): the signed-in device registers or removes the Expo push token the "new sign-in" and
// recovery notices are sent to. The device is the one the access token names (`did`), never one from the body, and no row is
// created here (only a passkey ceremony creates a device). The token is sealed at rest by the repository and is never logged
// or echoed in a problem body. Bearer only (an OTP-session or refresh token has no principal): no step-up, it moves no money.
// One transaction (T-2009): the account row is shared and the session read under it, then the device rows, so a sign-out, a removal,
// a recovery or a closure commits either before, and the request is a 401, or after, and finds the token that was written.
import { DomainError } from '@zuz/domain';
import { noContent, requirePrincipal, route, type Handler, type Principal } from '../http.ts';
import type { IdentityRepository } from './repository.ts';
import { requireStanding } from './step-up.ts';

export const PUSH_TOKEN_MAX = 200;
const EXPO = /^Expo(?:nent)?PushToken\[[^\]\s]+\]$/;

export function parsePushToken(body: unknown): string {
  const t = (body as { pushToken?: unknown } | undefined)?.pushToken;
  if (typeof t !== 'string' || t.length > PUSH_TOKEN_MAX || !EXPO.test(t)) {
    throw new DomainError('VALIDATION_FAILED', `pushToken must be an ExponentPushToken[…] or ExpoPushToken[…] of at most ${PUSH_TOKEN_MAX} characters`, { field: 'pushToken' });
  }
  return t;
}

export function pushTokenHandlers(identity: IdentityRepository): Record<string, Handler> {
  const apply = async (p: Principal, token: string | null) => {
    await identity.withTransaction(async (tx) => {
      await requireStanding(tx, p);
      if (!(await tx.setPushToken(p.partyId, p.deviceId, token))) throw new DomainError('NOT_FOUND', 'This device is not registered');
    });
    return noContent();
  };
  return {
    registerPushToken: route(async (req) => apply(requirePrincipal(req), parsePushToken(req.body))),
    removePushToken: route(async (req) => apply(requirePrincipal(req), null)),
  };
}
