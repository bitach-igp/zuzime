import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { staticPathHeaders } from './src/auth/security-headers.ts';

const nextConfig: NextConfig = {
  // Workspace packages ship TypeScript sources (exports point at src/index.ts). @zuz/demo loads only in a local development build's persona picker (T-1491).
  transpilePackages: ['@zuz/domain', '@zuz/ports', '@zuz/tokens', '@zuz/demo'],
  // The admin never serves anonymous traffic; the proxy enforces VPN + SSO (T-0116).
  poweredByHeader: false,
  // The image runs the traced server alone (T-0917): `.next/standalone` holds server.js and only the
  // modules it reaches, traced from the repository root so the workspace packages are found.
  output: 'standalone',
  // The console serves no remote images, and the optimiser would fetch any URL a visitor names (T-1510): with this, `/_next/image` answers 404 for every request.
  images: { unoptimized: true },
  // The paths the proxy skips (PROXY_MATCHER); every other answer gets its headers, with a per-request nonce, from the proxy.
  headers: async () => staticPathHeaders(),
  outputFileTracingRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
};

export default nextConfig;
