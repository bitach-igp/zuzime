import { otpChallengeStoreContract } from './auth.otp.contract.ts';
import { InMemoryOtpChallengeStore } from './auth.otp.ts';

otpChallengeStoreContract('in memory', () => new InMemoryOtpChallengeStore());
