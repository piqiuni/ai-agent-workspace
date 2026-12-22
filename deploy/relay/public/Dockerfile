# syntax=docker/dockerfile:1.7
# Build from the relay package context. Pin NODE_IMAGE by digest in deployment records.
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build --chown=1000:1000 /build/dist/src ./dist/src
RUN install -d -o 1000 -g 1000 -m 0700 /var/lib/sovrel-relay-public
USER 1000:1000
EXPOSE 8787 8788
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=5 \
  CMD ["node", "dist/src/healthcheck.js"]
CMD ["node", "dist/src/ops/publicMain.js"]
