# The database preparation image (T-0044). Built from the repository root:
#   docker build -f tools/migrate/Dockerfile .
# It runs `node db/prepare.mjs` as a one-off Fargate task inside the VPC: roles.sql, the service roles' passwords and grants, then
# every schema's migrations with Atlas. It carries psql and the Atlas binary, which the service images must not, so it is its own
# image (zuz/migrate in ECR, built by release.yml next to api, worker and admin). The Atlas version is pinned in three places kept
# equal (db/README.md): the ARG below, ATLAS_IMAGE in db/migrate.mjs (db/migrate.test.mjs checks it) and ATLAS_VERSION/ATLAS_SHA256 in ci.yml.
# T-1550: 1.4.4, not 1.3.x: Atlas 1.3.8 to 1.3.10 are built with github.com/andybalholm/brotli v1.2.0 (CVE-2026-111497, fixed in 1.2.7), which
# the release gate blocks as critical; 1.4.0 and later carry v1.2.7. The image's /atlas is byte-identical to Ariga's release binary.
ARG ATLAS_IMAGE=arigaio/atlas:1.4.4
FROM ${ATLAS_IMAGE} AS atlas

FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# T-1548: the base image's bundled npm carries cross-spawn 7.0.6 (fixed in 7.1.0), which the release gate blocks as critical.
# This image runs node, psql and Atlas and never npm, so npm is removed (as root, before USER node), as in the app images (T-1542).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY --from=atlas /atlas /usr/local/bin/atlas
WORKDIR /app
COPY --chown=node:node db ./db
USER node
# Atlas and psql write their scratch files under HOME; the task mounts a volume at /tmp and has a read-only root.
ENV HOME=/tmp
CMD ["node", "db/prepare.mjs"]
