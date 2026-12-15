// Sign-in page: one button for the staff passkey (T-1491), and Identity Center's until T-1492 removes it. The reason query explains why the admin is here.
import { SIGN_IN_REASON_TEXT, type SignInReason } from '../../../src/auth/guard.ts';
import { personaBranchAllowed, safeReturnTo } from '../../../src/auth/sign-in.ts';
import { getConfig, oidcConfigured } from '../../../src/config.ts';
import { SignIn } from './SignIn.tsx';

const isReason = (r: string | undefined): r is SignInReason => r !== undefined && r in SIGN_IN_REASON_TEXT;

export default async function SignInPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const reasonParam = typeof sp['reason'] === 'string' ? sp['reason'] : undefined;
  // The passkey needs the API (ADMIN_DATA=api). With neither it nor an identity provider the page says so, whatever the query carries (T-1507).
  const cfg = getConfig();
  const passkey = cfg.ADMIN_DATA === 'api';
  const sso = oidcConfigured(cfg);
  const closed = !passkey && !sso;
  const reason: SignInReason = closed ? 'sign_in_unavailable' : isReason(reasonParam) ? reasonParam : 'no_session';
  const returnTo = safeReturnTo(sp['return_to']);
  const start = `/auth/start?${new URLSearchParams({ return_to: returnTo }).toString()}`;
  return (
    <main style={{ maxWidth: 480, margin: '10vh auto', padding: 24 }}>
      <h1>Zuz admin</h1>
      <p role={reason === 'no_session' ? undefined : 'alert'}>{SIGN_IN_REASON_TEXT[reason]}</p>
      {passkey ? <SignIn demo={personaBranchAllowed(process.env.NODE_ENV, cfg.ADMIN_ENVIRONMENT)} returnTo={returnTo} /> : null}
      {sso ? (
        <p>
          <a href={start} className="button">
            Sign in with Identity Center
          </a>
        </p>
      ) : null}
      {closed ? null : (
        <p className="muted">
          New to Zuz admin? <a href="/auth/enrol">Use an invite code</a>
        </p>
      )}
    </main>
  );
}
