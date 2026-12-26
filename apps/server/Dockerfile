FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/canonical-ast/package.json packages/canonical-ast/
COPY packages/sdk/package.json packages/sdk/
COPY apps/server/package.json apps/server/
COPY apps/portal/package.json apps/portal/

RUN npm ci

COPY packages/canonical-ast packages/canonical-ast
COPY apps/server apps/server

RUN npm run build -w @dochub/canonical-ast && npm run build -w @dochub/server

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/packages/canonical-ast/package.json packages/canonical-ast/
COPY --from=builder /app/apps/server/package.json apps/server/

RUN npm ci --omit=dev -w @dochub/canonical-ast -w @dochub/server

COPY --from=builder /app/packages/canonical-ast/dist packages/canonical-ast/dist
COPY --from=builder /app/apps/server/dist apps/server/dist
COPY --from=builder /app/apps/server/drizzle apps/server/drizzle

RUN mkdir -p /app/uploads && chown -R node:node /app
USER node

EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4000/healthz || exit 1

CMD ["node", "apps/server/dist/index.js"]
