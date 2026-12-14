# The admin console image (T-0917). Built from the repository root:
#   docker build -f apps/admin/Dockerfile .
# Unlike the API and the worker, the console is compiled: Next builds it, workspace packages included,
# with no settings at all (T-0915), and the runtime stage keeps only the traced standalone server and the
# static assets. @zuz/tokens is built first: its `./css` export is a generated file under dist, which
# .dockerignore drops from the context. Every setting arrives as an environment variable when the task starts; nothing is baked in.
FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm install --frozen-lockfile --filter @zuz/admin... \
 && pnpm --filter @zuz/tokens build \
 && pnpm --filter @zuz/admin build \
 && find apps/admin/.next/standalone -type d -path '*/next/dist/compiled/cross-spawn' | grep -q . \
 && find apps/admin/.next/standalone -type d -path '*/next/dist/compiled/cross-spawn' -prune -exec rm -rf {} + \
 && ! find apps/admin/.next/standalone -type d -path '*/next/dist/compiled/cross-spawn' | grep -q .

FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
# T-1542: the runtime runs `node server.js` and never npm, and the base image's bundled npm carries cross-spawn 7.0.6 (the
# fix is 7.1.0), so npm is removed here, as root, before USER node. The build stage likewise drops Next's vendored copy of
# cross-spawn (next/dist/compiled/cross-spawn, same file in 16.4.5 and 16.5.1, only its CLI commands such as `next upgrade`
# require it, never server.js) from the standalone output, so no cross-spawn older than 7.1.0 ships.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/apps/admin/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/admin/.next/static ./apps/admin/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/admin/server.js"]
