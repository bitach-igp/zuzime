// Test support (T-1890): a session is issued only to a party that has an account, so a test that makes its people by hand signs them up first.
import { randomBytes, randomInt } from 'node:crypto';
import { Secret } from '@zuz/domain';
import type { IdentityRepository } from './auth/repository.ts';
import { createPiiCipher } from './crypto/pii.ts';

/** Throwaway personal-data keys, for a test whose app says `preview`, `staging` or `prod` and so takes them from its caller (T-2182). */
export const testPii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

/**
 * Gives `partyId` an active account with `roles` and a phone of its own, unless it has an account already (which is left as it is), and
 * answers the party id, so a call site can wrap the id it passes on. `identity` is the repository of the app that issues the session: its
 * row in `identity.user_account` on Postgres, its entry in memory.
 */
export async function signedUp(identity: Pick<IdentityRepository, 'findUser' | 'createUser'>, partyId: string, roles: readonly string[] = ['member']): Promise<string> {
  if (!(await identity.findUser(partyId))) {
    await identity.createUser({ partyId, phone: `+999${randomInt(1_000_000_000, 9_999_999_999)}`, status: 'active', roles, createdAt: new Date().toISOString() });
  }
  return partyId;
}
