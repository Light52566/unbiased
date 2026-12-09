# Expo web app with server output (app.json `web.output: "server"`), run by
# apps/app/server.js on Node. Pages are rendered per request so story links carry their
# own og:/twitter: tags for link previews. Built by .github/workflows/deploy.yml from the repo root.
FROM node:22-slim AS build
WORKDIR /repo
RUN corepack enable
# Relative on purpose: Caddy serves the web app and /api from the same origin.
ARG EXPO_PUBLIC_API_URL=/api
ENV EXPO_PUBLIC_API_URL=$EXPO_PUBLIC_API_URL
COPY . .
RUN pnpm install --frozen-lockfile
# The app imports built workspace packages (@unbiased/shared exports dist/), so build them first.
RUN pnpm --filter "app^..." run --if-present build
RUN cd apps/app && npx expo export --platform web --output-dir /web/dist
# The server bundle is self-contained; at runtime only expo-server (no dependencies) is needed.
RUN mkdir -p /web/node_modules \
  && cp -rL apps/app/node_modules/expo-server /web/node_modules/expo-server \
  && cp apps/app/server.js /web/server.js

FROM node:22-slim
WORKDIR /app
# API_INTERNAL_URL (set in infra/prod/compose.yml) is where story pages read link-preview data.
ENV NODE_ENV=production PORT=8081
COPY --from=build /web ./
USER node
EXPOSE 8081
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "server.js"]
