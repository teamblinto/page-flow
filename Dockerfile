# syntax=docker/dockerfile:1
FROM node:24-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app

FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm config set store-dir /pnpm/store && pnpm install --frozen-lockfile
RUN pnpm build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @page-flow/worker deploy --prod /out/worker && \
    pnpm --filter @page-flow/preview-gateway deploy --prod /out/preview-gateway && \
    pnpm --filter @page-flow/db deploy --prod /out/db

# catalog.json and tokens.json of every supported kit version (D2). A version equal to
# fixture-kit's comes from that folder; any other is fetched from GitHub Packages with the
# NPM_TOKEN secret mount, never a layer.
FROM node:24-slim AS kits
WORKDIR /kits
COPY infra/kits.json infra/lp-runtime/kit.npmrc /tmp/
COPY infra/lp-runtime/fixture-kit /tmp/fixture-kit
RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN set -eu; \
  fixture=$(node -p "require('/tmp/fixture-kit/package.json').version"); \
  for v in $(node -p "require('/tmp/kits.json').supported.join(' ')"); do \
    mkdir "$v"; \
    if [ "$v" = "$fixture" ]; then \
      cp /tmp/fixture-kit/catalog.json /tmp/fixture-kit/tokens.json "$v/"; \
    else \
      NPM_CONFIG_USERCONFIG=/tmp/kit.npmrc npm pack --silent --pack-destination /tmp "@page-flow/lp-kit@$v"; \
      tar -xzf "/tmp/page-flow-lp-kit-$v.tgz" -C "$v" --strip-components=1 package/catalog.json package/tokens.json; \
    fi; \
    node -e "if (require('/kits/$v/catalog.json').kitVersion !== '$v') throw new Error('catalog.json is not kit $v')"; \
  done

FROM node:24-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
USER node

FROM runtime AS web
COPY --from=build --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=node:node /app/apps/web/public ./apps/web/public
ENV PORT=3000 HOSTNAME=0.0.0.0
EXPOSE 3000
CMD ["node", "apps/web/server.js"]

FROM runtime AS worker
COPY --from=build --chown=node:node /out/worker ./
COPY --from=build --chown=node:node /app/apps/worker/dist ./dist
COPY --from=kits /kits /opt/page-flow/kits
COPY infra/project-template /opt/page-flow/project-template
CMD ["node", "dist/index.js"]

FROM runtime AS preview-gateway
COPY --from=build --chown=node:node /out/preview-gateway ./
COPY --from=build --chown=node:node /app/apps/preview-gateway/dist ./dist
ENV PORT=8080
EXPOSE 8080
CMD ["node", "dist/index.js"]

FROM runtime AS migrate
COPY --from=build --chown=node:node /out/db ./packages/db
COPY --from=build --chown=node:node /app/packages/db/dist ./packages/db/dist
COPY --from=build --chown=node:node /app/packages/db/drizzle ./packages/db/drizzle
CMD ["node", "packages/db/dist/migrate.js"]
