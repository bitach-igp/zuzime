// Google Identity adapter for FederatedIdPPort (T-0117, REQ-AUTH-004). OAuth 2.0 authorization code
// with a static client secret and PKCE (T-1915); the id_token is verified against Google's JWKS; revocation hits
// oauth2.googleapis.com/revoke. No Google SDK; everything goes through the injected fetch.
import { createHmac } from 'node:crypto';
import { type Clock } from '@zuz/ports';
import { type FetchLike, OidcFederatedIdPAdapter, readJson } from '../federated-idp.oidc.ts';

export const GOOGLE_ENDPOINTS = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  jwks: 'https://www.googleapis.com/oauth2/v3/certs',
  revoke: 'https://oauth2.googleapis.com/revoke',
} as const;

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

export interface GoogleFederatedIdPOptions {
  clientId: string;
  /** OAuth client secret. Never logged. */
  clientSecret: string;
  fetch?: FetchLike;
  clock?: Clock;
  jwksMaxAgeMs?: number;
}

export class GoogleFederatedIdPAdapter extends OidcFederatedIdPAdapter {
  private readonly google: GoogleFederatedIdPOptions;
  constructor(google: GoogleFederatedIdPOptions) {
    if (!google.clientId || !google.clientSecret) throw new Error('Google federated IdP: clientId and clientSecret are required');
    super('google', {
      clientId: google.clientId,
      issuers: GOOGLE_ISSUERS,
      endpoints: GOOGLE_ENDPOINTS,
      // The identity only: `openid` alone, and the member picks which Google account.
      authorizeParams: { scope: 'openid', prompt: 'select_account' },
      algorithms: ['RS256'],
      ...(google.fetch ? { fetch: google.fetch } : {}),
      ...(google.clock ? { clock: google.clock } : {}),
      ...(google.jwksMaxAgeMs !== undefined ? { jwksMaxAgeMs: google.jwksMaxAgeMs } : {}),
    });
    this.google = google;
  }

  /**
   * HMAC of the flow's nonce under the client secret: nothing to store between the two calls, and the public nonce alone does not give it.
   * It rests on two things. The caller mints a random nonce of at least 128 bits for each flow, so no two flows share a verifier. The
   * client secret is the same at both calls: changing it ends the flows in progress.
   */
  protected override pkceVerifier(nonce: string): string {
    return createHmac('sha256', this.google.clientSecret).update(`zuz:pkce:v1:${nonce}`).digest('base64url');
  }

  protected async clientSecret(): Promise<string> {
    return this.google.clientSecret;
  }

  protected async revokeBody(refreshToken: string): Promise<Record<string, string>> {
    return { token: refreshToken };
  }

  protected async alreadyRevoked(res: Response): Promise<boolean> {
    // Google answers 400 invalid_token once a token has been revoked or has expired.
    if (res.status !== 400) return false;
    const body = await readJson(res);
    return body?.['error'] === 'invalid_token';
  }
}
