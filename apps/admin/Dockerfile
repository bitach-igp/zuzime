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
 && pnpm --filter @zuz/admin build

# T-1547: Next's vendored cross-spawn (next/dist/compiled/cross-spawn) is below 7.1.0, which the release's critical-CVE
# gate refuses, so its contents are replaced in the standalone output by tools/release/removed-cross-spawn: a package that is
# not cross-spawn (name zuz-removed-cross-spawn, version 0.0.0) whose function throws when called. The directory is NOT
# deleted (T-1542 did, and the container died at start: Next's server startup, next/dist/lib/helpers/install.js, requires
# this path while the server's own require of `next/dist/server/lib/start-server` loads, which server.js does first thing, so
# the path must resolve; only Next's CLI commands such as `next upgrade` would ever call it). The build fails if the vendored directory is
# missing (a Next release moved it: this step must be looked at again), if any replaced directory is not exactly the two
# placeholder files, and, last, if the server's own startup require chain does not resolve from the standalone app directory.
RUN find apps/admin/.next/standalone -type d -path '*/next/dist/compiled/cross-spawn' | grep -q . \
 && find apps/admin/.next/standalone -type d -path '*/next/dist/compiled/cross-spawn' -prune -exec sh -c 'for d; do rm -rf "$d" && mkdir "$d" && cp tools/release/removed-cross-spawn/index.js tools/release/removed-cross-spawn/package.json "$d"/ && cmp "$d/index.js" tools/release/removed-cross-spawn/index.js && cmp "$d/package.json" tools/release/removed-cross-spawn/package.json && test "$(ls -A "$d" | wc -l)" -eq 2 || exit 1; done' sh {} + \
 && (cd apps/admin/.next/standalone/apps/admin && node -e "require('next'); require('next/dist/server/lib/start-server'); require('next/dist/lib/install-dependencies'); require('next/dist/compiled/cross-spawn')")

FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
# T-1542: the runtime runs `node server.js` and never npm, and the base image's bundled npm carries cross-spawn 7.0.6 (the
# fix is 7.1.0), so npm is removed here, as root, before USER node. Next's vendored copy of cross-spawn is replaced in the
# build stage (T-1547, above): the standalone server does require that path at start, so it is a throwing placeholder, not absent.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0
COPY --from=build --chown=node:node /app/apps/admin/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/admin/.next/static ./apps/admin/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/admin/server.js"]
