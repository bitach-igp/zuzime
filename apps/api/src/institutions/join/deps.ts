// The join page (T-2073, REQ-INS-031): what its handlers are built from, and the one gate they all ask. The page runs outside production
// only, so `joinOn` needs the flag and a stated environment that is not `prod`; an app built with no environment answers off.
import { DomainError, type APP_ENVS } from '@zuz/domain';
import type { AuditService } from '../../audit/service.ts';
import type { OtpService } from '../../auth/otp.ts';
import type { CeremonyRateLimiter } from '../../auth/rate-limit.ts';
import type { IdentityRepository } from '../../auth/repository.ts';
import type { StepUpService } from '../../auth/step-up.ts';
import type { FeatureFlags } from '../../billing/capabilities.ts';
import type { PiiCipher } from '../../crypto/pii.ts';
import type { Database } from '../../db.ts';
import type { RecipientProfileService } from '../../identity/recipient-profile.ts';
import type { FundingDetailsService } from '../../me/funding-details.ts';
import type { WebLinks } from '../../web-links.ts';
import type { StaffOf } from '../staff-role.ts';

export interface JoinDeps {
  db: Database;
  flags: FeatureFlags;
  /** The deployment as stated (`AppOptions.appEnv`), never a default: `undefined` is off. */
  appEnv: (typeof APP_ENVS)[number] | undefined;
  pii: PiiCipher;
  identity: IdentityRepository;
  otp: OtpService;
  audit: AuditService;
  stepUp: StepUpService;
  staffOf: StaffOf;
  webLinks: WebLinks;
  /** The member app origin the links are built on, as a browser sends it in `Origin`. Throws where `webLinks` cannot build one. */
  webOrigin: () => string;
  /** 30 a minute, unless a call gives its own limit. Give each count its own context: the limiters share one table. */
  minuteRate: CeremonyRateLimiter;
  /** 20 an hour, the same way. */
  hourRate: CeremonyRateLimiter;
  fundingDetails: FundingDetailsService;
  recipientProfile: RecipientProfileService;
}

/** Whether the join page answers at all: the flag is on, the environment is stated and it is not production. */
export async function joinOn(d: Pick<JoinDeps, 'flags' | 'appEnv'>): Promise<boolean> {
  return d.appEnv !== undefined && d.appEnv !== 'prod' && (await d.flags.isOn('phase1.joinPage'));
}

export const joinOff = (): DomainError => new DomainError('FEATURE_OFF', 'Joining by link is not available');
