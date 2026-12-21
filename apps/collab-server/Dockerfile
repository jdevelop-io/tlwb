# ponytail: single stage, whole monorepo, sources run through tsx. A
# multi-stage build with a bundler is the upgrade when image size or
# cold start matters.
FROM node:22-alpine

WORKDIR /app
RUN corepack enable

COPY . .
RUN pnpm install --frozen-lockfile --prod

ENV NODE_ENV=production
EXPOSE 3000

# Not root: a flaw in a server that takes public WebSocket, upload and
# MCP traffic must not be able to rewrite the code it runs. The files
# stay owned by root and are only read. tsx is started directly rather
# than through `pnpm start`: corepack keeps pnpm under /root, which
# another user cannot read, and pnpm would try to download it again.
USER node
WORKDIR /app/apps/collab-server
CMD ["node_modules/.bin/tsx", "src/main.ts"]
