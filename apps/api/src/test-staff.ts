// Test staff (T-1493, ADR-020 section 3): a staff token minted from a real staff account, its roles and a live session, so the
// fixtures match production rows. The account, role and passkey rows go through StaffRepository and the session through StaffAuthService.
// Role grants carry a random `approvalId` that points at no approval (staff_role needs one for anything but a founding admin's admin
// grant); nothing reads approval provenance yet, so a test that starts to must create real approvals.
import { randomBytes } from 'node:crypto';
import { SignJWT } from 'jose';
import { Secret, uuidv7 } from '@zuz/domain';
import { AuthSimulator, SimPasskeyDevice, fixedClock, type PasskeyRegistrationOptions } from '@zuz/ports';
import { StaffAuthService } from './admin/staff-auth.ts';
import { StaffRepository } from './admin/staff-repository.ts';
import { STAFF_AUDIENCE, STAFF_ISSUER, STAFF_TOKEN_TTL_MS } from './admin/staff-token.ts';
import { AuditService } from './audit/service.ts';
import { PostgresIdentityRepository } from './auth/pg-repository.ts';
import { CeremonyRateLimiter } from './auth/rate-limit.ts';
import { createPiiCipher } from './crypto/pii.ts';
import type { Database } from './db.ts';

const pii = createPiiCipher({ dataKey: new Secret(randomBytes(32).toString('base64')), indexKey: new Secret(randomBytes(32).toString('base64')) });

export interface TestStaff {
  /** The `identity.staff_account` id: the token's `sub`. */
  staffId: string;
  /** The live `identity.staff_session` id: the token's `sid` (the newest one after `signIn`). */
  sessionId: string;
  /** The opaque session secret (the API keeps its hash), for `StaffAuthService.resolveSession`. */
  sessionSecret: string;
  /**
   * Signs the account in again at `at`: a new session (8 hours, 30 idle minutes from `at`) that later tokens carry. For a test that moves
   * its clock past the old session's idle or absolute limit and means the same person to act again (T-1494 checks the session on every request).
   */
  signIn(at: Date): Promise<void>;
  /** The simulator passkey enrolled for the account, for tests that sign a step-up ceremony. */
  device: SimPasskeyDevice;
  /** The roles the account holds, exactly as named (the verifier reads the live grants and implies none, T-1494). */
  roles: readonly string[];
  /** A staff token signed with the test console key, issued at `now` (default: when the account was made). */
  token(now?: Date): Promise<string>;
}

export interface StaffForOptions {
  /** The test console's private key (the matching public JWK is what the test gives the app). */
  key: CryptoKey;
  /** The key id in the JWKS; default `admin-1`. */
  kid?: string;
  /** When the account, its session and the default token are made; default the wall clock. */
  now?: Date;
  /** How long a token lives (the verifier still refuses one older than 5 minutes); default 5 minutes. */
  ttlSeconds?: number;
}

const made = new WeakMap<Database, Map<string, TestStaff>>();
/** What each label was made with, so a second call with another key, kid or ttl is caught, not silently served the first token's settings. */
const madeWith = new WeakMap<TestStaff, { key: CryptoKey; kid: string; ttlSeconds: number }>();

/**
 * An `active` staff account with exactly `roles`, an enrolled simulator passkey and a live session. The same label in one database
 * returns the same account (asking for other roles under it is a mistake and throws), so a test names a person once.
 */
export async function staffFor(db: Database, label: string, roles: readonly string[], opts: StaffForOptions): Promise<TestStaff> {
  const byLabel = made.get(db) ?? new Map<string, TestStaff>();
  made.set(db, byLabel);
  const known = byLabel.get(label);
  if (known) {
    if ([...known.roles].sort().join() !== [...roles].sort().join()) throw new Error(`staffFor: '${label}' already has roles [${known.roles.join(', ')}], not [${roles.join(', ')}]`);
    const w = madeWith.get(known)!;
    if (w.key !== opts.key || w.kid !== (opts.kid ?? 'admin-1') || w.ttlSeconds !== (opts.ttlSeconds ?? STAFF_TOKEN_TTL_MS / 1000)) throw new Error(`staffFor: '${label}' was made with another key, kid or ttlSeconds`);
    return known;
  }
  const now = opts.now ?? new Date();
  const repo = new StaffRepository(db, pii);
  const staffId = await repo.createAccount({ displayName: label.slice(0, 120), email: `${uuidv7(now)}@staff.zuz.example`, status: 'active', createdVia: 'invite', now });
  for (const role of roles) await repo.grantRole({ staffId, role, now, approvalId: uuidv7(now) });
  const clock = fixedClock(now.toISOString());
  const port = new AuthSimulator(clock);
  const device = new SimPasskeyDevice();
  const registered = await device.register(await port.registrationOptions({ id: staffId, name: label }) as PasskeyRegistrationOptions);
  await repo.addPasskey({ credentialId: registered.credentialId, staffId, publicKey: registered.publicKey, counter: 0, now });
  const limiter = new CeremonyRateLimiter({ repo: new PostgresIdentityRepository(db, pii), index: (v, c) => pii.index(v, c), limitPerMinute: 1000, bucketContext: 'identity.auth_rate_bucket.staff' });
  const service = new StaffAuthService({ repo, port, audit: new AuditService(db), clock, limiter });
  const { session, sessionSecret } = await service.createSession(staffId, now);
  const sessionId = session.sessionId;
  const staff: TestStaff = {
    staffId,
    sessionId,
    sessionSecret,
    device,
    roles: [...roles],
    async signIn(at) {
      const again = await service.createSession(staffId, at);
      staff.sessionId = again.session.sessionId;
      staff.sessionSecret = again.sessionSecret;
    },
    token: (at = now) =>
      new SignJWT({ roles: [...roles], sid: staff.sessionId })
        .setProtectedHeader({ alg: 'ES256', kid: opts.kid ?? 'admin-1' })
        .setIssuer(STAFF_ISSUER)
        .setAudience(STAFF_AUDIENCE)
        .setSubject(staffId)
        .setIssuedAt(Math.floor(at.getTime() / 1000))
        .setExpirationTime(Math.floor(at.getTime() / 1000) + (opts.ttlSeconds ?? STAFF_TOKEN_TTL_MS / 1000))
        .sign(opts.key),
  };
  madeWith.set(staff, { key: opts.key, kid: opts.kid ?? 'admin-1', ttlSeconds: opts.ttlSeconds ?? STAFF_TOKEN_TTL_MS / 1000 });
  byLabel.set(label, staff);
  return staff;
}

/** The account `staffFor` already made for `label` in this database; for assertions on who acted. */
export function staffOf(db: Database, label: string): TestStaff {
  const s = made.get(db)?.get(label);
  if (!s) throw new Error(`staffOf: no staff '${label}' made in this database`);
  return s;
}
