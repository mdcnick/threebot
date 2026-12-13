FROM node:22-bookworm-slim AS base
WORKDIR /app
RUN node -e "const [major, minor] = process.versions.node.split('.').map(Number); if (major < 22 || (major === 22 && minor < 18)) process.exit(1)"

FROM base AS build
COPY web/package*.json ./web/
COPY server/package*.json ./server/
RUN npm ci --prefix web && npm ci --prefix server
COPY package.json ./
COPY shared/ ./shared/
COPY server/ ./server/
COPY web/ ./web/
RUN npm run build --prefix web && npm prune --omit=dev --prefix server

FROM base AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3780 THREEBOT_HOME=/data/threebot
RUN mkdir -p "$THREEBOT_HOME" && chown node:node "$THREEBOT_HOME"
COPY package.json LICENSE NOTICE ./
COPY docs/ ./docs/
COPY assets/ ./assets/
COPY shared/ ./shared/
COPY --from=build /app/server ./server/
COPY --from=build /app/web/dist ./web/dist/
USER node
EXPOSE 3780
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "--env-file-if-exists=.env", "server/gateway.mjs"]
