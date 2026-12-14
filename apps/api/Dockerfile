# The API image (T-0021). Built from the repository root:
#   docker build -f apps/api/Dockerfile .
# Node runs the TypeScript sources directly with --experimental-strip-types (every package on the
# runtime path is erasable-syntax only, T-0016/T-0017), so there is no compile step. Node refuses to
# strip types under node_modules, so the workspace layout is kept: a filtered production install links
# @zuz/* to packages/* and apps/* instead of copying them (which is what `pnpm deploy` would do, and
# why it is not used here).
FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
COPY --chown=node:node . .
# npm is removed once the install is done: the base image's bundled npm carries cross-spawn 7.0.6 (fixed in 7.1.0, T-1542);
# pnpm comes from corepack and the process starts with node, so nothing needs npm at run time.
RUN pnpm install --frozen-lockfile --prod --filter @zuz/api... \
 && pnpm store prune \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
 && chown -R node:node /app
USER node
WORKDIR /app/apps/api
EXPOSE 3000
CMD ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "src/index.ts"]
