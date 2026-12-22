// One outbound https transport for URLs someone else supplies (REQ-NOT-002, REQ-AGT-003). The host is
// resolved once, every answer must pass the address guard, and the connection goes to a checked address
// while the certificate is verified for the URL's host. No redirect is followed, no connection is reused,
// one deadline covers resolution to last byte, and errors carry a fixed text: nothing from the request.
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as tlsSocket, type TLSSocket } from 'node:tls';

export interface PinnedTarget {
  address: string;
  port: number;
  servername: string;
}

export interface PinnedRequest {
  method: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  deadlineMs: number;
  /** Response body bytes kept; the connection closes when there are more. */
  maxBytes: number;
  signal?: AbortSignal;
}

export interface PinnedResponse {
  status: number;
  headers: { get(name: string): string | null };
  truncated: boolean;
  text(): Promise<string>;
}

export interface PinnedDeps {
  resolve: (hostname: string) => Promise<string[]>;
  isPublic: (address: string) => boolean;
  /** Opens the byte stream HTTP is spoken over; TLS to the checked address unless a test replaces it. */
  connect?: (target: PinnedTarget) => Duplex;
}

const MESSAGES = {
  url: 'URL must be https, a host name, port 443 and no credentials',
  resolve: 'Host did not resolve',
  address: 'Host must resolve to public addresses only',
  deadline: 'Request passed its deadline or was aborted',
  network: 'Request failed',
} as const;

export class PinnedHttpsError extends Error {
  readonly reason: keyof typeof MESSAGES;
  constructor(reason: keyof typeof MESSAGES) {
    super(MESSAGES[reason]);
    this.reason = reason;
    this.name = reason === 'deadline' ? 'AbortError' : 'PinnedHttpsError';
  }
}

export function tlsConnect({ address, port, servername }: PinnedTarget): TLSSocket {
  return tlsSocket({ host: address, port, servername, rejectUnauthorized: true });
}

function parseUrl(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new PinnedHttpsError('url');
  }
  // URL drops a default port, so any port left is not 443.
  if (url.protocol !== 'https:' || url.port || url.username || url.password) throw new PinnedHttpsError('url');
  if (url.hostname.startsWith('[') || isIP(url.hostname)) throw new PinnedHttpsError('url');
  return url;
}

export function pinnedHttps({ resolve, isPublic, connect = tlsConnect }: PinnedDeps) {
  return async (target: string, init: PinnedRequest): Promise<PinnedResponse> => {
    const url = parseUrl(target);
    return new Promise((done, fail) => {
      let settled = false;
      let socket: Duplex | undefined;
      const finish = (): boolean => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        init.signal?.removeEventListener('abort', expire);
        socket?.destroy();
        return true;
      };
      const refuse = (reason: keyof typeof MESSAGES) => {
        if (finish()) fail(new PinnedHttpsError(reason));
      };
      const expire = () => refuse('deadline');
      const timer = setTimeout(expire, init.deadlineMs);
      init.signal?.addEventListener('abort', expire);
      if (init.signal?.aborted) return expire();

      const read = (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const answer = (truncated: boolean) => {
          if (!finish()) return;
          const body = Buffer.concat(chunks).subarray(0, init.maxBytes);
          const get = (name: string) => {
            const value = res.headers[name.toLowerCase()];
            return value === undefined ? null : [value].flat().join(', ');
          };
          done({ status: res.statusCode ?? 0, headers: { get }, truncated, text: async () => new TextDecoder().decode(body) });
        };
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size > init.maxBytes) answer(true);
        });
        res.on('end', () => answer(false));
        res.on('error', () => refuse('network'));
      };

      const send = (address: string) => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(init.headers ?? {})) headers[name.toLowerCase()] = value;
        headers['host'] = url.host;
        headers['connection'] = 'close';
        if (init.body !== undefined) headers['content-length'] = String(Buffer.byteLength(init.body));
        socket = connect({ address, port: 443, servername: url.hostname });
        socket.on('error', () => refuse('network'));
        const opened = socket;
        const req = httpRequest({ method: init.method, path: `${url.pathname}${url.search}`, headers, createConnection: () => opened }, read);
        req.on('error', () => refuse('network'));
        req.end(init.body);
      };

      void resolve(url.hostname)
        .catch(() => [])
        .then((addresses) => {
          if (settled) return;
          // IPv4 first: a single address is tried, and not every network routes IPv6.
          const first = addresses.find((a) => isIP(a) === 4) ?? addresses[0];
          if (first === undefined) return refuse('resolve');
          if (!addresses.every((a) => isPublic(a))) return refuse('address');
          send(first);
        })
        .catch(() => refuse('network'));
    });
  };
}
