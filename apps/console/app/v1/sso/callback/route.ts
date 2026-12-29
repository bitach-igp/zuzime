// The redirect URI the IdP sends the browser back to (T-1814): on the console, because the API's binding cookie returns only here.
import { browserIp } from '../../../../src/api.ts';
import { getConfig } from '../../../../src/config.ts';
import { relayCallback } from '../../../../src/sso.ts';

export async function GET(request: Request): Promise<Response> {
  const cfg = getConfig();
  // The address this server's load balancer saw for the browser, as the start and the exchange send it (T-2154, T-2253).
  return relayCallback(request, { apiUrl: cfg.CONSOLE_API_URL, environment: cfg.CONSOLE_ENVIRONMENT, clientIp: browserIp(request.headers.get('x-forwarded-for')) });
}
