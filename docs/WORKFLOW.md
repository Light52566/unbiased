# How work moves through Unbiased

```
 idea / bug ──► Issue (template) ──► PM agent triage ──► Backlog
                                        │ labels, size, milestone,
                                        │ acceptance criteria, splits L
                                        ▼
                                      Ready ──► human or `agent:implement`
                                                     │
                                                     ▼
                                               In progress ──► PR "Closes #N"
                                                                  │
                            CI (ci-ok) + PR hygiene + review agent ◄┘
                                                                  │
                                    ❌ changes needed ─► @claude fixes (max 3 rounds)
                                    ✅ ready ─► human merges ─► archived
                                                                  │
                         Deploy: GHCR images → home beta PC (runner), OTA update ◄───┘
                         PM agent: close issues, open follow-ups, promote next Ready
```

## Board columns

| Column | Meaning | Who moves it |
|---|---|---|
| Backlog | Triaged, not ready | PM agent / board sync on issue open |
| Ready | Specified, unblocked, sized ≤ M | PM agent (`status:ready`) |
| In progress | Someone is on it | Assigning a person, or `agent:implement` |
| In review | PR open | Board sync on PR open |
| Blocked | Waits on a decision, secret or other issue | `status:blocked` |

There is no Done column. When an issue or PR closes, board sync archives its card, so the
board shows only open work. Closed cards stay in the project's archive.

## Milestones (roadmap phases)

| Milestone | Goal | Target |
|---|---|---|
| M0 Foundations | Monorepo, app shell, API, DB, CI | 2026-12-18 |
| M1 Ingest and read | Sources for US/EU/TR, ingestion, readable feed | 2027-01-15 |
| M2 Bias scoring | Axes, scorers, snippet scoring, filters, eval sets | 2027-02-12 |
| M3 Events and balance | Event grouping, compare view, balanced feeds | 2027-03-05 |
| M4 Accounts and lists | Sign-in, bookmarks, lists, sync | 2027-03-19 |
| M5 Harden and release | Classifiers, monitoring, accessibility, stores | 2027-04-09 |

## Sizing

XS < 1 hour · S ≈ half a day · M ≈ 1–2 days · L = split it. One card is one PR.

## Talking to the agents

- `@claude <request>` in any issue or PR comment: the implementer answers or makes the change.
- Label an issue `agent:implement`: the implementer builds it and opens a PR.
- Label an issue `agent:triage`: the PM agent triages it again.
- Actions › Claude PR review › Run workflow: re-review a PR on demand.
- Actions › Claude project manager › Run workflow: status report now.

## Cost guardrails

- Review and PM agents use Sonnet; the implementer uses Opus. Change `--model` in the workflows.
- The PM agent may add `agent:implement` to at most 2 small issues at a time.
- The review ↔ implementer loop stops after 3 rounds and asks the maintainer.
- Tests that call paid LLM APIs never run in CI.
