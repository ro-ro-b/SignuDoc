FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build && npm prune --omit=dev --no-audit --no-fund && rm -rf .next/cache

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
RUN install -d -m 0700 -o node -g node /var/lib/signudoc/files /var/lib/signudoc/outbox

COPY --from=build --chown=node:node /app/.next ./.next
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json /app/next.config.ts /app/README.md /app/LICENSE /app/THIRD_PARTY_NOTICES.md ./
COPY --from=build /app/LICENSES ./LICENSES
COPY --from=build /app/public ./public
COPY --from=build /app/docs ./docs
COPY --from=build /app/db ./db
COPY --from=build /app/src/assets ./src/assets
COPY --from=build /app/scripts ./scripts

USER node
