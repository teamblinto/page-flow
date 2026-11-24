# syntax=docker/dockerfile:1
# Build: docker build --build-arg KIT_VERSION=<v> [--secret id=NPM_TOKEN,env=NPM_TOKEN] -t lp-runtime:<v> infra/lp-runtime
FROM node:24-slim
# COREPACK_HOME outside /root so the non-root user can run the prepared pnpm.
# The first pnpm run downloads its native binary next to the corepack wrapper; do it here so
# containers started with --network none never need to.
# D22: pnpm 12.18.0 rejects manage-package-manager-versions (global config.yaml, PNPM_CONFIG_*
# and pnpm-workspace.yaml), so only the template's missing packageManager field keeps offline
# builds from hanging. pnpm also hangs offline verifying a project's dependencies (they live in
# /node_modules, not the project), hence VERIFY_DEPS_BEFORE_RUN=false; an env var because
# project containers run with HOME=/tmp.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_HOME=/opt/corepack \
  PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate && pnpm --version \
  && chmod -R a+rX /opt/corepack

# Deps live in /node_modules, not /workspace/node_modules: Node, Vite, TypeScript and ESLint all
# resolve by walking up parent directories, so a bind-mounted /workspace with no node_modules
# finds them. NODE_PATH would not work: ESM imports and Vite's resolver ignore it.
# The project template's vite.config must allow serving them: server.fs.allow = [".", "/node_modules"].
# shortcut: exact top-level pins but no lockfile; add one if transitive drift ever bites.
# The kit is one more dependency, installed in the same npm run so the tree is resolved once.
# A KIT_VERSION equal to fixture-kit's version installs that folder (no kit is published yet);
# any other comes from GitHub Packages. NPM_TOKEN is only a secret mount; kit.npmrc reads it
# from the env, so it never reaches a layer.
ARG KIT_VERSION
COPY package.json kit.npmrc /
COPY fixture-kit /tmp/fixture-kit
RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN set -eu; cd /; \
  : "${KIT_VERSION:?pass --build-arg KIT_VERSION}"; \
  spec="$KIT_VERSION"; \
  if [ "$KIT_VERSION" = "$(node -p "require('/tmp/fixture-kit/package.json').version")" ]; then \
    spec=file:/tmp/fixture-kit; \
  fi; \
  npm pkg set "dependencies.@page-flow/lp-kit=$spec"; \
  NPM_CONFIG_USERCONFIG=/kit.npmrc npm install --install-links --no-audit --no-fund; \
  node -e "const v=process.argv[1]; for (const f of ['package.json','catalog.json']) { \
    const j=require('/node_modules/@page-flow/lp-kit/'+f); \
    if ((j.version ?? j.kitVersion) !== v) throw new Error(f+' is not kit '+v); }" "$KIT_VERSION"; \
  npm cache clean --force; rm -rf /kit.npmrc /tmp/fixture-kit

ENV PATH=/node_modules/.bin:$PATH
USER node
WORKDIR /workspace
EXPOSE 5173
CMD ["vite", "--host", "0.0.0.0", "--port", "5173", "--strictPort"]
