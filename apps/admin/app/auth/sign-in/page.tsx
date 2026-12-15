// Sign-in page: one button for the staff passkey (T-1491), and the seeded personas on a local development build (T-1489). The reason query explains why the admin is here.
import { SIGN_IN_REASON_TEXT, type SignInReason } from '../../../src/auth/guard.ts';
import { personaBranchAllowed, safeReturnTo } from '../../../src/auth/sign-in.ts';
import { getConfig } from '../../../src/config.ts';
import { SignIn } from './SignIn.tsx';

const isReason = (r: string | undefined): r is SignInReason => r !== undefined && r in SIGN_IN_REASON_TEXT;

/** Memory data has no API to hold a passkey session, so there is nothing to sign in to (ADR-020: the passkey is the only sign-in). */
const NO_API_COPY = 'Staff sign-in needs the API (ADMIN_DATA=api).';

export default async function SignInPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const reasonParam = typeof sp['reason'] === 'string' ? sp['reason'] : undefined;
  const cfg = getConfig();
  const passkey = cfg.ADMIN_DATA === 'api';
  const reason: SignInReason = isReason(reasonParam) ? reasonParam : 'no_session';
  const returnTo = safeReturnTo(sp['return_to']);
  return (
    <main style={{ maxWidth: 480, margin: '10vh auto', padding: 24 }}>
      <h1>Zuz admin</h1>
      <p role={reason === 'no_session' ? undefined : 'alert'}>{passkey ? SIGN_IN_REASON_TEXT[reason] : NO_API_COPY}</p>
      {passkey ? <SignIn demo={personaBranchAllowed(process.env.NODE_ENV, cfg.ADMIN_ENVIRONMENT)} returnTo={returnTo} /> : null}
      {passkey ? (
        <p className="muted">
          New to Zuz admin? <a href="/auth/enrol">Use an invite code</a>
        </p>
      ) : null}
    </main>
  );
}
