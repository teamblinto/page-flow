FROM node:24-slim
# COREPACK_HOME outside /root so the non-root user can run the prepared pnpm.
# The first pnpm run downloads its native binary next to the corepack wrapper; do it here so
# containers started with --network none never need to.
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_HOME=/opt/corepack
RUN corepack enable && corepack prepare pnpm@12.18.0 --activate && pnpm --version \
  && chmod -R a+rX /opt/corepack

# Deps live in /node_modules, not /workspace/node_modules: Node, Vite, TypeScript and ESLint all
# resolve by walking up parent directories, so a bind-mounted /workspace with no node_modules
# finds them. NODE_PATH would not work: ESM imports and Vite's resolver ignore it.
# The project template's vite.config must allow serving them: server.fs.allow = [".", "/node_modules"].
# shortcut: exact top-level pins but no lockfile; add one if transitive drift ever bites.
COPY package.json /package.json
RUN cd / && npm install --no-audit --no-fund && npm cache clean --force

ENV PATH=/node_modules/.bin:$PATH
USER node
WORKDIR /workspace
EXPOSE 5173
CMD ["vite", "--host", "0.0.0.0", "--port", "5173", "--strictPort"]
