import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Workspace packages ship TypeScript sources (exports point at src/index.ts). @zuz/demo and the
  // seeded passkeys in @zuz/ports load only in a local development build's persona picker.
  transpilePackages: ['@zuz/domain', '@zuz/ports', '@zuz/sdk', '@zuz/tokens', '@zuz/demo'],
  poweredByHeader: false,
  // The development server would print a server action's arguments, and some hold a person's contact details (T-1813).
  // The sign-in callback's address holds a one-time code and state (T-1814): no request line is written for it.
  logging: { serverFunctions: false, incomingRequests: { ignore: [/^\/v1\/sso\/callback/] } },
  // The image runs the traced server alone (T-0047): `.next/standalone` holds server.js and only the
  // modules it reaches, traced from the repository root so the workspace packages are found.
  output: 'standalone',
  outputFileTracingRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
};

export default nextConfig;
