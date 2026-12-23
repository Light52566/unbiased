# Expo web app with server output (app.json `web.output: "server"`), run by
# apps/app/server.js on Node. Pages are rendered per request so story links carry their
# own og:/twitter: tags for link previews. Built by .github/workflows/deploy.yml from the repo root.
FROM node:22-slim AS build
WORKDIR /repo
# sentry-cli (source map upload below) verifies TLS with the system CA store, which the slim
# image lacks; Node and pnpm bring their own, so only the upload needs this.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN corepack enable
# Relative on purpose: Caddy serves the web app and /api from the same origin.
ARG EXPO_PUBLIC_API_URL=/api
ENV EXPO_PUBLIC_API_URL=$EXPO_PUBLIC_API_URL
# Error tracking (Sentry, see apps/app/src/monitoring.ts): off unless a DSN is passed.
# APP_VERSION (the git sha, passed by deploy.yml) becomes the release and `commit` tag.
ARG EXPO_PUBLIC_SENTRY_DSN=
ARG EXPO_PUBLIC_SENTRY_ENVIRONMENT=
ARG APP_VERSION=
ENV EXPO_PUBLIC_SENTRY_DSN=$EXPO_PUBLIC_SENTRY_DSN \
  EXPO_PUBLIC_SENTRY_ENVIRONMENT=$EXPO_PUBLIC_SENTRY_ENVIRONMENT \
  APP_VERSION=$APP_VERSION
# Source map upload: org and project as build args, the auth token as a build secret
# (`--secret id=sentry_auth_token`). Without the token, maps are not uploaded.
ARG SENTRY_ORG=
ARG SENTRY_PROJECT=
COPY . .
RUN pnpm install --frozen-lockfile
# The app imports built workspace packages (@unbiased/shared exports dist/), so build them first.
RUN pnpm --filter "app^..." run --if-present build
RUN cd apps/app && npx expo export --platform web --source-maps --output-dir /web/dist
# Upload the source maps when a token is given, then drop them so they are not served.
# A failed upload only costs readable stack traces, so it warns instead of failing the deploy.
RUN --mount=type=secret,id=sentry_auth_token,required=false \
  cd apps/app \
  && if [ -s /run/secrets/sentry_auth_token ]; then \
    SENTRY_AUTH_TOKEN="$(cat /run/secrets/sentry_auth_token)" \
    npx sentry-expo-upload-sourcemaps /web/dist \
    || echo "WARNING: Sentry source map upload failed; web stack traces will be minified"; \
  fi \
  && find /web/dist -name '*.map' -delete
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
