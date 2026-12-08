# Static export of the Expo web app, served by Caddy inside the container.
# Built by .github/workflows/deploy.yml from the repo root.
FROM node:22-slim AS build
WORKDIR /repo
RUN corepack enable
# Relative on purpose: Caddy serves the web app and /api from the same origin.
ARG EXPO_PUBLIC_API_URL=/api
ENV EXPO_PUBLIC_API_URL=$EXPO_PUBLIC_API_URL
COPY . .
RUN pnpm install --frozen-lockfile
# Workspace packages (e.g. @unbiased/shared) export ./dist, which .dockerignore
# excludes; build the app's dependencies so Metro can resolve them.
RUN pnpm turbo run build --filter='app^...'
RUN cd apps/app && npx expo export --platform web --output-dir /out

FROM caddy:2-alpine
COPY --from=build /out /srv
# Single-page app fallback: unknown paths serve index.html.
RUN printf ':80 {\n\troot * /srv\n\ttry_files {path} {path}.html /index.html\n\tfile_server\n}\n' > /etc/caddy/Caddyfile
EXPOSE 80
