# syntax=docker/dockerfile:1
FROM node:22.22.2-bookworm AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
# Optional CA secret supports corporate/cloud HTTPS proxies without disabling TLS.
RUN --mount=type=secret,id=npm_ca \
    if [ -f /run/secrets/npm_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/npm_ca; fi; \
    npm ci --no-audit --no-fund --fetch-retries=1 --fetch-timeout=30000 --foreground-scripts

FROM node:22.22.2-bookworm-slim
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN chmod -R a+rX /app && mkdir -p /app/data && chown node:node /app/data
USER node
ENV DATA_DIR=/app/data
EXPOSE 3000
CMD ["node", "--import", "tsx", "src/server.ts"]
