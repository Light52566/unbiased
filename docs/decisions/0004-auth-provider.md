# 0004: Sign-in uses self-hosted Better Auth

Status: accepted (issue #51, decided by Ata on 2026-12-11)

## Context

M4 adds accounts: sign-in with an email link, Apple and Google (#52), then lists,
bookmarks and sync on top of a user id (#53 to #56, #502). The closed beta is
self-hosted on one Docker Compose server (decision in #11, `docs/self-hosting.md`).
Reading the feed must keep working without an account.

Options compared:

| | Self-hosted Better Auth | Clerk | Supabase Auth |
|---|---|---|---|
| Where user data lives | our Postgres | Clerk (US) | a separate Supabase project (EU region possible) |
| Cost | none | free tier, then per user | free tier, then per project |
| Expo support | `@better-auth/expo` | first-party Expo SDK | `supabase-js` |
| Fits the self-hosted beta | yes, runs inside `apps/api` | adds a vendor | adds a second database |

## Decision

Use [Better Auth](https://better-auth.com) inside the Hono API, with its tables in our
Postgres.

- Server: mount the handler at `/api/auth/*` in `apps/api`
  ([Hono guide](https://hono.dev/examples/better-auth)). Use the Drizzle adapter, and keep the
  auth tables in `packages/db` with the other tables, migrated by Drizzle.
- App: use the Expo client plugin ([guide](https://better-auth.com/docs/integrations/expo)),
  which stores the session in `expo-secure-store`. On the web, use cookies.
- Methods: email link (magic link plugin), Apple and Google. Each method is turned on only
  when its env vars are set, so the beta can start with email link alone.
- Anonymous reading stays as it is. Sign-in only gates lists, bookmarks and sync.

## Consequences

- New env vars, documented in `.env.example`: `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`,
  an email sender for magic links, and the Apple and Google client ids and secrets.
- Apple and Google sign-in need Ata's developer accounts. Email link needs an SMTP or
  email API account. No agent creates these accounts.
- User data stays on the beta server, which keeps EU and Türkiye data under our control.
- We own upgrades and security fixes. Pin the Better Auth version and follow its releases.
- Revisit when leaving the beta, together with hosting (#11).
