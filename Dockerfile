# API, worker and one-shot migrator use this pinned runtime; refresh after reviewing upstream security updates.
FROM node:24-alpine@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8 AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/admin/package.json apps/admin/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/security/package.json packages/security/package.json
COPY packages/storage/package.json packages/storage/package.json
COPY packages/application/package.json packages/application/package.json
COPY packages/connectors/package.json packages/connectors/package.json
RUN npm ci --ignore-scripts
COPY tsconfig*.json ./
COPY apps ./apps
COPY packages ./packages
COPY scripts/migrate.ts scripts/operator-database.ts scripts/
COPY migrations ./migrations
RUN npm run build && npm run build:migrator && npm prune --omit=dev --ignore-scripts

FROM node:24-alpine@sha256:a34ab6d7f6f4813f4d0c5469d74685604b962fbdbf5793a7bc7b4998ecb867c8
LABEL org.opencontainers.image.title="Relory" \
      org.opencontainers.image.description="Shared memory and project context for coding agents"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/dist-migrator ./dist-migrator
COPY --from=build --chown=node:node /app/migrations ./dist-migrator/migrations
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
USER node
EXPOSE 3000
CMD ["node", "dist/apps/api/src/main.js"]
