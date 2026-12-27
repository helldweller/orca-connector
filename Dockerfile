# The build output is JavaScript only, so it runs on the builder's own platform, without emulation.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production ORCA_CONNECTOR_DB=/data/orca-connector.db SQLITE_TMPDIR=/data
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
COPY --from=build /app/src/contract/LICENSE ./LICENSE.orca
COPY LICENSE slack-manifest.yaml ./
RUN install -d -o 10001 -g 10001 -m 0700 /data \
    && chmod 0755 dist/src/cli/main.js \
    && ln -s /app/dist/src/cli/main.js /usr/local/bin/orca-connector

USER 10001:10001
EXPOSE 8787
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/connected', { signal: AbortSignal.timeout(2000) }).then(r => { process.exitCode = r.ok ? 0 : 1 }, () => { process.exitCode = 1 })"]
ENTRYPOINT ["orca-connector"]
CMD ["serve", "--host", "0.0.0.0", "--public-url", "http://127.0.0.1:8787"]
