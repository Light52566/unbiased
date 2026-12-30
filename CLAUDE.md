# Unbiased: working agreement for humans and agents

Unbiased is a news app that shows the bias of each story on axes the reader picks
(economic left/right, social libertarian/authoritarian, government alignment),
groups coverage of the same event, and lets readers balance their feed.
Launch regions: United States, the EU and Türkiye, open to any country.

Plans that define the work:
- Roadmap (architecture, data model, phases): https://claude.ai/artifact/JLTDJtziNWM5g8d9AKS3sM
- Bias research (axes, scoring method, launch regions): https://claude.ai/artifact/TyrBNnJz8gJVwm3fJjqL9v

## Repo layout (target)

```
apps/app        Expo + Expo Router (iOS, Android, web)
apps/api        Hono REST API (TypeScript), OpenAPI from zod
services/worker Python (uv): fetch, extract, embed, score, cluster; FastAPI /score
packages/db     Drizzle schema + migrations (single source of truth for tables)
packages/shared zod types (Filter, Article, Score, Axis) + API client
packages/ui     BiasMeter, AxisPicker, StoryCard, EventCompare
packages/config eslint, tsconfig, prettier
infra/          docker-compose: Postgres 17 + pgvector, Redis
data/sources/   curated source lists per country (YAML)
```

## Commands

| What | Command |
|---|---|
| Install | `pnpm install` and `cd services/worker && uv sync --dev` |
| Local stack | `docker compose -f infra/docker-compose.yml up -d` |
| Lint / typecheck / test / build (TS) | `pnpm turbo run lint typecheck test build` |
| Worker checks | `cd services/worker && uv run ruff check . && uv run ruff format --check . && uv run mypy . && uv run pytest -m "not llm"` |

CI (`.github/workflows/ci.yml`) runs exactly these. A PR is mergeable only when the `ci-ok` check is green.

## Rules for every change

1. **One issue, one PR.** Every PR links its issue with `Closes #N`. No issue? Open one first (use the templates).
2. **Stay in scope.** Do what the issue's acceptance criteria say. Found something else? Open a new issue, don't fold it in.
3. **Small PRs.** Aim for under ~400 changed lines excluding lockfiles and generated code. Size M is the largest card; split anything bigger.
4. **Tests with the change.** New behaviour gets a test. Bug fixes get a test that failed before the fix.
5. **No secrets in code.** Use env vars; document new ones in `.env.example`.
6. **Scores are versioned.** Any change to a scorer bumps its `scorer_version`. Never overwrite old scores.
7. **Multilingual by default.** Never assume English: store `language` and `country` on sources and articles, keep UI strings in i18n files (en, tr to start), and test scoring code with at least one non-English fixture.
8. **Tests that call paid LLM APIs** are marked `@pytest.mark.llm` (Python) or live in `*.llm.test.ts`; CI skips them.
9. **Conventional commits**: `feat(api): …`, `fix(worker): …`, `chore(ci): …`, `docs: …`.
10. **Agents never merge, force-push to main, change secrets or edit workflow permissions.** A human merges.

## Labels

- `type:` feature, bug, task, chore, docs, decision, epic
- `area:` app, api, worker, db, scoring, infra, ci, data
- `size:` XS (<1h), S (half day), M (1 to 2 days), L (must be split)
- `priority:` p0 (blocks others), p1 (this milestone), p2 (nice to have)
- `region:` us, eu, tr, global
- `status:` needs-triage, ready, blocked
- `agent:` implement (the implementer picks it up), triage (re-run PM triage)
- `review:` approved-by-agent, changes-requested

Milestones are the roadmap phases: M0 Foundations … M5 Harden and release.

## Agents

Definitions live in `.claude/agents/`. GitHub workflows run them:

| Agent | File | Runs when |
|---|---|---|
| Project manager | `project-manager.md` | issue opened, `agent:triage` label, PR merged, weekdays 06:00 UTC |
| Implementer | `implementer.md` | `agent:implement` label on an issue, or `@claude` in a comment |
| PR reviewer | `pr-reviewer.md` | PR opened, updated or marked ready |
| Conflict fixer | (prompt in `resolve-conflicts.yml`) | CI finishes on main, hourly: merges main into open PRs that conflict |

See `docs/WORKFLOW.md` for the full loop.
