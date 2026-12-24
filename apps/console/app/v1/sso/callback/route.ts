// The redirect URI the IdP sends the browser back to (T-1814): on the console, because the API's binding cookie returns only here.
import { getConfig } from '../../../../src/config.ts';
import { relayCallback } from '../../../../src/sso.ts';

export async function GET(request: Request): Promise<Response> {
  const cfg = getConfig();
  return relayCallback(request, { apiUrl: cfg.CONSOLE_API_URL, environment: cfg.CONSOLE_ENVIRONMENT });
}
