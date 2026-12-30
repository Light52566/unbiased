# Runbook: database backups and restore

The beta's Postgres (scores, sources, events, accounts and readers' lists) is dumped every
night and can be restored from any of the last 14 dumps.

| | |
|---|---|
| What is backed up | The whole `unbiased` database (`pg_dump`, plain SQL, gzipped): every table, the pgvector extension and its indexes, and the migrations table |
| How often | Once a day at 03:30 local time, or within an hour of the server starting again if it was off then (hourly cron on the server, `backup.sh --if-due`) |
| Kept | The newest 14 dumps in `~/unbiased-beta/backups/`, plus copies at `BACKUP_REMOTE` (rclone) |
| Worst-case data loss | About a day while the server is on: everything since the last dump. The database does not change while the server is off. If backups keep failing, a warning goes to `backups/backup.log` and Sentry once the newest is over 36 hours old |
| Restore time | 54 s to load a 188 MB dump on the cloud server (2026-12-27) |
| Not in the dump | Redis (arq job queue and LLM response cache, both rebuilt by themselves) and the Hugging Face model cache |

Setup of the nightly job and the off-PC copy: [self-hosting.md, step 6](../self-hosting.md#6-off-pc-backups).

## Drill (no downtime)

Run once a month, and after any change to the backup setup or a Postgres upgrade.

```bash
cd ~/unbiased-beta
ls -lt backups/ | head -3                      # is last night's dump there, and not tiny?
./restore.sh --check backups/unbiased-$(date +%F).sql.gz
```

It loads the dump into a scratch database (`unbiased_restore`), stops on the first SQL
error, prints the rows of every table in the backup next to the live database, and drops
the scratch database. The app keeps running. A pass looks like:

```
table                                  backup         live
articles                                 2190         2190
bias_axes                                   3            3
sources                                    73           73
...
check passed: the backup restores cleanly (scratch database dropped, live data untouched)
```

The backup counts can be a little lower than live ones (rows written since 03:30). A table
at 0 in the backup that has rows live, or an error, is a failed drill: fix the backup before
anything else. A `-` in the live column means the table is in the backup but not in the live
database: expected for a table dropped by a migration since the dump, or for every table when
the live database is gone; otherwise find out why before trusting either side. Add a line to
the log below either way.

Both `backup.sh` and `restore.sh` refuse a dump that does not end with pg_dump's
`PostgreSQL database dump complete` line, so a dump cut between two statements (which would
load without an error) is caught too.

Also try one copy from `BACKUP_REMOTE` now and then, since that is the copy that matters
when the PC is gone: `rclone copy "$BACKUP_REMOTE/unbiased-<date>.sql.gz" /tmp/` and run the
check on it.

## Real restore

Use when the live data is lost or damaged (a bad migration, a mistaken delete, a dead disk).

1. Pick the newest dump from before the damage: `ls -lt backups/`. On a new PC, set up the
   stack first ([self-hosting.md](../self-hosting.md)), start Postgres with
   `docker compose up -d postgres`, and copy the dump in from `BACKUP_REMOTE`.
2. Run `./restore.sh --check <file>` and read the counts.
3. Run `./restore.sh <file>`. It loads the dump into a scratch database, stops `api`,
   `worker` and `jobs`, renames the live database to `unbiased_before_<timestamp>`, puts the
   restored one in its place, and starts the services again. If the load fails, nothing is
   stopped or renamed. If the swap fails after the services are stopped, the script renames
   the live database back to `unbiased` and starts the services again.
4. Check the app: `curl -s localhost:8080/api/health` reports `"db":"ok"`, the feed loads,
   and an account can sign in.
5. Once it looks right, drop the old database:
   `docker compose exec postgres dropdb -U unbiased unbiased_before_<timestamp>`.
   To undo instead, stop the three services and rename the databases back with
   `ALTER DATABASE ... RENAME TO ...` (`docker compose exec postgres psql -U unbiased -d postgres`).
   If the script fails partway, nothing is lost: the old database is still there as
   `unbiased_before_<timestamp>` (or still `unbiased`, if it failed before the rename).
   Check with `docker compose exec postgres psql -U unbiased -d postgres -c '\l'`, rename as
   needed, and run `docker compose start api worker jobs`, which may still be stopped.
6. If the dump is older than the latest migration (you restored after a deploy), run
   `docker compose --profile migrate run --rm migrate`.
7. Readers' sessions issued after the dump are gone; they sign in again.

## Drill log

| Date | Where | Dump | Result | Time | Who |
|---|---|---|---|---|---|
| 2026-12-15 | Disposable pgvector:pg17 container, migrations and seed from `main` (73 sources, 3 axes) plus 2,190 synthetic articles with 1024-d embeddings | 337 KB, made with `backup.sh`'s `pg_dump` command | Passed: `--check` counts matched on all 24 tables; a real restore after deleting 73 articles brought back all 2,190, with the HNSW index; a cut gzip file and a dump cut short were refused with the live data untouched | Dump 1 s, restore 1 s | Claude (#61) |
| 2026-12-23 | Beta PC, real data | `unbiased-2026-12-23.sql.gz`, 161 MB, made at 03:30 | Passed: `--check` loaded all 31 tables without an error; run at 22:03, no table had more rows in the backup than live, and none was empty that has rows live (articles 21,188 of 22,225, scores 98,673 of 106,364). No dumps exist for 2026-12-18 to 21 (#840) | Load 36 s, whole check 49 s | Ata (#839) |
| 2026-12-27 | New cloud server, real data from Google Drive (`BACKUP_REMOTE`) | `unbiased-2026-12-26.sql.gz` | Passed: `--check` loaded all 31 tables without an error (articles 24,604, scores 116,610). The live column was nearly empty because the server was new. The real restore of `unbiased-2026-12-27.sql.gz` (188 MB, articles 24,701) followed in the move and loaded in 54 s | Load 36 s | Ata (#316) |

`bash infra/prod/restore.test.sh` repeats the restore checks in CI on every pull request.
