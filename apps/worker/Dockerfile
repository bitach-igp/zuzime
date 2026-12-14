# The worker image (T-0022). Built from the repository root:
#   docker build -f apps/worker/Dockerfile .
# Same shape as the API's (apps/api/Dockerfile): Node runs the TypeScript sources with
# --experimental-strip-types and the workspace layout is kept, because Node refuses to strip types under
# node_modules and the worker imports the API's services as @zuz/api/*. No port: the worker serves
# nothing; ECS stops it with SIGTERM, and it lets running jobs finish before it exits.
FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
COPY --chown=node:node . .
# npm is removed once the install is done: the base image's bundled npm carries cross-spawn 7.0.6 (fixed in 7.1.0, T-1542);
# pnpm comes from corepack and the process starts with node, so nothing needs npm at run time.
RUN pnpm install --frozen-lockfile --prod --filter @zuz/worker... \
 && pnpm store prune \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
 && chown -R node:node /app
USER node
WORKDIR /app/apps/worker
CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "src/index.ts"]
