# syntax=docker/dockerfile:1
# Build: docker build -t page-flow-intake:latest infra/intake-image  (D15; no registry)
# Run only through the worker's runOneShot: network none, read-only rootfs, inputs bound at /in.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY intake.mjs ./
USER node
ENTRYPOINT ["node", "/app/intake.mjs"]
