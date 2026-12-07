FROM node:26.14.0-trixie-slim@sha256:978934d865338a577408d699044dc4a7adfad546af0114143d72c00589645247 AS base

FROM base AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/client/package.json packages/client/package.json
COPY packages/mcp/package.json packages/mcp/package.json
RUN npm install --global "$(node -p "require('./package.json').packageManager")" \
    && npm ci
COPY tsconfig.base.json ./
COPY packages/client/ packages/client/
COPY packages/mcp/ packages/mcp/
RUN npm run build && npm ci --omit=dev

FROM base AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/client/package.json ./packages/client/package.json
COPY --from=build /app/packages/client/dist ./packages/client/dist
COPY --from=build /app/packages/mcp/package.json ./packages/mcp/package.json
COPY --from=build /app/packages/mcp/dist ./packages/mcp/dist
COPY --from=build /app/packages/mcp/fixtures ./packages/mcp/fixtures
# Private state volume mount point; the named volume inherits this ownership
# and mode, so the non-root user keeps session, installation key and locks in
# an owner-only directory.
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
ENV KITAPLUS_STATE_DIR=/data
USER node
HEALTHCHECK --interval=10s --timeout=3s --start-period=3s --start-interval=1s \
  CMD ["node", "-e", "const host = process.env.KITAPLUS_BIND_HOST === '::1' ? '[::1]' : '127.0.0.1'; fetch('http://' + host + ':' + (process.env.KITAPLUS_PORT ?? '3000') + '/healthz').then(r => { if (!r.ok) process.exitCode = 1; }).catch(() => { process.exitCode = 1; });"]
ENTRYPOINT ["node", "/app/packages/mcp/dist/cli.js"]
# Production is the default; the synthetic fixture service stays available as
# an explicit command (`docker compose run --rm kitaplus-mcp fixture serve`).
CMD ["serve", "http"]
