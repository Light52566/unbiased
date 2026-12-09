# API image. Built by .github/workflows/deploy.yml from the repo root:
#   docker build -f apps/api/Dockerfile .
FROM node:22-slim AS build
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter @unbiased/api... --filter @unbiased/db...
RUN pnpm --filter @unbiased/api --filter "@unbiased/db..." build
# Self-contained folders with dist/ and production dependencies only.
RUN pnpm --filter @unbiased/api deploy --prod --legacy /out
# The db package ships dist/ plus the SQL migrations in drizzle/ (see its "files").
RUN pnpm --filter @unbiased/db deploy --prod --legacy /db

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=3000
# Optional: pass the git sha so /health reports it (falls back to package.json version).
ARG APP_VERSION
ENV APP_VERSION=${APP_VERSION}
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/api/dist ./dist
# Migrations: `node db/dist/migrate.js` (the `migrate` service in infra/prod/compose.yml).
COPY --from=build /db ./db
# Curated source lists for `node db/dist/seed.js`. The seed resolves data/sources/ three
# levels up from db/dist/ (as it does from packages/db/src/ in the repo), so /data/sources.
# Guarded by packages/db/src/deploy-seed.test.ts.
COPY --from=build /repo/data/sources /data/sources
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/server.js"]
