# 0005: The open beta runs on the rented server

Status: accepted (issue #307, decided by Ata on 2026-12-30)

## Context

The closed beta ran on a home PC until 2026-12-27, when the whole stack (web app, API, worker,
Postgres, Redis) moved to one rented server (#316, [runbook](../runbooks/cloud-server.md)). #307
asked where the open beta should run, and #82 planned to move the web app to EAS Hosting. The
move answered both.

| | One rented server (today) | Managed Postgres + worker server + EAS Hosting | Home PC |
|---|---|---|---|
| Hosting cost a month | €8.30 before VAT | about $70 to $105 (estimate of 2026-12-09) | about $5 to $8 of electricity |
| Uptime | data centre, one machine | best, no single machine | power cuts, sleep, Windows updates |
| Backups | our daily dump, copied to Google Drive | included | our daily dump |
| Effort | already running and deployed on every merge | new setup and three vendors | none, but someone keeps the PC on |

## Decision

Keep everything on the one server: Contabo Cloud VPS 6 in Germany (6 vCPU, 12 GB RAM), behind
Cloudflare Tunnel. The web app stays there too; it does not move to EAS Hosting, so #82 is closed.

## When to revisit

The next step up is a bigger server of the same kind, by the runbook's "Moving to another server".
Managed Postgres comes after that. Look again when one of these happens:

- the load test for 5,000 monthly users (#910) misses its target of p95 under 500 ms for cached
  feed reads;
- memory stays above 80%, or the disk passes 70%;
- the server causes more than one outage in a month.

## Consequences

- One machine is one point of failure. If it is lost, we restore the last daily backup on a new
  server, so up to a day of data can be lost.
- Reader data stays in the EU, on a server we run.
- Security updates and backups are ours to look after.
