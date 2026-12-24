// Client ID Metadata Documents (T-1003, REQ-AGT-003, THR-11, THR-14): a client is its https
// metadata URL. The fetch is SSRF-guarded: https only, no credentials or ports, the host must
// resolve to public addresses only, 5 KB cap, 1 s timeout, redirects refused, cached 24 h.
import { pinnedHttps, type PinnedDeps } from '@zuz/adapters';
import { DomainError, isPublicAddress } from '@zuz/domain';
import type { Database, SqlClient } from '../db.ts';

export const CIMD_MAX_BYTES = 5 * 1024;
export const CIMD_TIMEOUT_MS = 1000;
export const CIMD_CACHE_MS = 24 * 3_600_000;
export const CLIENT_NAME_MAX = 80;
export const CLIENT_URI_MAX = 200;
const CLIENT_HOST_MAX = 100;

export interface ClientMetadata {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  client_uri?: string;
  logo_uri?: string;
  scope?: string;
  token_endpoint_auth_method?: string;
}

export type Resolver = (hostname: string) => Promise<string[]>;
export type Fetcher = (url: string, init: { signal: AbortSignal; redirect: 'manual' }) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

/** The default transport: resolves once and connects only to the address it checked, within the limits above. */
export function cimdFetcher(resolve: Resolver, connect?: PinnedDeps['connect']): Fetcher {
  const send = pinnedHttps({ resolve, isPublic: isPublicAddress, ...(connect ? { connect } : {}) });
  // Past the cap by one byte, and by the three of a byte-order mark that is dropped, so that an over-long document is seen as over-long.
  return (url, init) => send(url, { method: 'GET', headers: { accept: 'application/json', 'user-agent': 'zuzime-client-metadata' }, signal: init.signal, deadlineMs: CIMD_TIMEOUT_MS, maxBytes: CIMD_MAX_BYTES + 4 });
}

export class CimdRegistry {
  private readonly db: Database;
  private readonly resolve: Resolver;
  private readonly fetchImpl: Fetcher;
  private readonly clock: () => Date;
  constructor(
    db: Database,
    resolve: Resolver,
    fetchImpl: Fetcher,
    clock: () => Date = () => new Date(),
  ) {
    this.db = db;
    this.resolve = resolve;
    this.fetchImpl = fetchImpl;
    this.clock = clock;
  }

  /** Registers (or refreshes) a client from its metadata URL. Refuses anything the guard does not like. */
  async register(clientId: string): Promise<ClientMetadata> {
    const cached = await this.db.query<{ metadata: ClientMetadata; fetched_at: string | Date; status: string }>('select metadata, fetched_at, status from agent.client where client_id = $1', [clientId]);
    const c = cached.rows[0];
    if (c?.status === 'blocked') throw new DomainError('AGENT_NOT_ALLOWED', 'Client is blocked');
    // A cached document outside the bounds of what may be shown is read again (T-1971).
    if (c && this.clock().getTime() - new Date(c.fetched_at).getTime() < CIMD_CACHE_MS && showable(c.metadata)) return c.metadata;

    const url = this.guardUrl(clientId);
    const addresses = await this.resolve(url.hostname).catch(() => []);
    if (addresses.length === 0 || !addresses.every(isPublicAddress)) throw new DomainError('AGENT_NOT_ALLOWED', 'Client metadata host must resolve to public addresses only');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CIMD_TIMEOUT_MS);
    let text: string;
    let status: number;
    let contentLength: string | null;
    try {
      const res = await this.fetchImpl(url.href, { signal: controller.signal, redirect: 'manual' });
      status = res.status;
      contentLength = res.headers.get('content-length');
      if (status >= 300 && status < 400) throw new DomainError('AGENT_NOT_ALLOWED', 'Client metadata must not redirect');
      if (status !== 200) throw new DomainError('AGENT_NOT_ALLOWED', `Client metadata fetch returned ${status}`);
      if (contentLength && Number(contentLength) > CIMD_MAX_BYTES) throw new DomainError('AGENT_NOT_ALLOWED', 'Client metadata over 5 KB');
      text = await res.text();
    } catch (e) {
      if (e instanceof DomainError) throw e;
      throw new DomainError('AGENT_NOT_ALLOWED', (e as Error).name === 'AbortError' ? 'Client metadata fetch timed out' : 'Client metadata fetch failed');
    } finally {
      clearTimeout(timer);
    }
    if (Buffer.byteLength(text, 'utf8') > CIMD_MAX_BYTES) throw new DomainError('AGENT_NOT_ALLOWED', 'Client metadata over 5 KB');
    const metadata = parseMetadata(text, clientId);
    await this.db.query(
      `insert into agent.client (client_id, name, metadata, fetched_at) values ($1, $2, $3, $4)
       on conflict (client_id) do update set name = excluded.name, metadata = excluded.metadata, fetched_at = excluded.fetched_at`,
      [clientId, metadata.client_name, JSON.stringify(metadata), this.clock()],
    );
    return metadata;
  }

  /** The client write of a block (T-1873), in the caller's transaction: it stands or falls with the grants and the audit row. */
  async block(tx: Pick<SqlClient, 'query'>, clientId: string, reason: string): Promise<void> {
    await tx.query(`update agent.client set status = 'blocked', blocked_reason = $2 where client_id = $1`, [clientId, reason]);
  }

  /** The client write of an unblock, in the caller's transaction. */
  async unblock(tx: Pick<SqlClient, 'query'>, clientId: string): Promise<void> {
    await tx.query(`update agent.client set status = 'active', blocked_reason = null where client_id = $1`, [clientId]);
  }

  private guardUrl(clientId: string): URL {
    let url: URL;
    try {
      url = new URL(clientId);
    } catch {
      throw new DomainError('VALIDATION_FAILED', 'client_id must be a URL');
    }
    if (url.protocol !== 'https:') throw new DomainError('AGENT_NOT_ALLOWED', 'client_id must be https');
    if (url.username || url.password) throw new DomainError('AGENT_NOT_ALLOWED', 'client_id must not carry credentials');
    if (url.port && url.port !== '443') throw new DomainError('AGENT_NOT_ALLOWED', 'client_id must use port 443');
    if (url.hash) throw new DomainError('AGENT_NOT_ALLOWED', 'client_id must not have a fragment');
    // T-1971: the member reads the whole host before connecting.
    if (url.hostname.length > CLIENT_HOST_MAX) throw new DomainError('AGENT_NOT_ALLOWED', 'client_id host is too long');
    if (/^(\d+\.){3}\d+$/.test(url.hostname) || url.hostname.startsWith('[')) throw new DomainError('AGENT_NOT_ALLOWED', 'client_id must be a hostname, not an IP');
    if (url.hostname === 'localhost' || url.hostname.endsWith('.local') || url.hostname.endsWith('.internal')) throw new DomainError('AGENT_NOT_ALLOWED', 'client_id host not allowed');
    return url;
  }
}

/**
 * A redirect URI a client may list: https, or http on a loopback host for a native or command-line client
 * (OAuth 2.1 §8.4.2, RFC 8252 §7.3; T-1017). Never a fragment, never credentials.
 */
export function allowedRedirectUri(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (u.hash || u.username || u.password) return false;
  return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname));
}

/** The host of a client id, where its metadata was read (T-1971); none for an id that is not a URL. */
export const clientHost = (clientId: string): string | undefined => (URL.canParse(clientId) ? new URL(clientId).host : undefined);

/** T-1971: an assistant's name is its own words on the consent screen: one bounded line of visible text. */
function allowedClientName(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > CLIENT_NAME_MAX) return false;
  // U+2800 and U+FFF9 to U+FFFB look blank without being spaces.
  if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}\u2800\uFFF9-\uFFFB]/u.test(v)) return false;
  // Judged without the characters that are never drawn: something to read, and no pile of marks on one character.
  const seen = v.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, '');
  return /[\p{L}\p{N}]/u.test(seen) && !/\p{M}{3}/u.test(seen);
}

/** T-1971: its home page is shown as written: a bounded https address in printable ASCII, with a host and no credentials. */
function allowedClientUri(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > CLIENT_URI_MAX) return false;
  // As written, not as a URL parser would repair it: it drops spaces and line breaks and reads a backslash as a slash.
  if (!/^https:\/\/(?!\/)[\x21-\x7e]+$/i.test(v) || v.includes('\\') || /^https:\/\/[^/?#]*@/i.test(v)) return false;
  return URL.canParse(v);
}

/** Whether what a metadata document says of itself may be shown to a member (T-1971). */
export const showable = (m: Partial<ClientMetadata>): boolean => allowedClientName(m.client_name) && (m.client_uri === undefined || allowedClientUri(m.client_uri));

function parseMetadata(text: string, clientId: string): ClientMetadata {
  let doc: Partial<ClientMetadata>;
  try {
    doc = JSON.parse(text) as Partial<ClientMetadata>;
  } catch {
    throw new DomainError('AGENT_NOT_ALLOWED', 'Client metadata is not JSON');
  }
  if (doc.client_id !== clientId) throw new DomainError('AGENT_NOT_ALLOWED', 'client_id in the document must equal its URL');
  if (!allowedClientName(doc.client_name)) throw new DomainError('AGENT_NOT_ALLOWED', `client_name required: one line of visible text, ≤ ${CLIENT_NAME_MAX} chars`);
  if (doc.client_uri !== undefined && !allowedClientUri(doc.client_uri)) throw new DomainError('AGENT_NOT_ALLOWED', `client_uri must be an https URL, ≤ ${CLIENT_URI_MAX} chars, without credentials`);
  if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0 || !doc.redirect_uris.every(allowedRedirectUri)) throw new DomainError('AGENT_NOT_ALLOWED', 'redirect_uris must be https, or http on a loopback host');
  return { client_id: clientId, client_name: doc.client_name, redirect_uris: doc.redirect_uris, ...(doc.client_uri ? { client_uri: doc.client_uri } : {}), ...(doc.logo_uri ? { logo_uri: doc.logo_uri } : {}), ...(doc.scope ? { scope: doc.scope } : {}), ...(doc.token_endpoint_auth_method ? { token_endpoint_auth_method: doc.token_endpoint_auth_method } : {}) };
}
