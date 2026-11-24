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
