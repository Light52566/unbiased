# Runbook: the beta's cloud server

Since 2026-12-27 the beta runs on one rented Linux server instead of the home PC (#316): the
same Docker Compose stack, the same Cloudflare Tunnel and the same public address. The stack
itself is described in [self-hosting.md](../self-hosting.md); this page covers what is specific
to the server.

| | |
|---|---|
| Server | Contabo Cloud VPS 6, Germany: 6 vCPU, 12 GB RAM, Ubuntu 24.04 (x86-64, which the images need) |
| Stack folder | `~/unbiased-beta` of the everyday user, who can use Docker but has no sudo |
| Deploys | Every merge to `main`, through the GitHub Actions runner on the server (label `unbiased-beta`) |
| Public URL | Cloudflare Tunnel (`cloudflared` in the stack). No port is open except SSH |
| Backups | Hourly cron, one dump a day, copied to `BACKUP_REMOTE` ([database-restore.md](database-restore.md)) |

The server's address is not written here because the repo is public. It is in the Contabo panel.

## Getting in

Password logins over SSH are off. Use the SSH key, as the everyday user for the stack and as
`root` for system work. Keep a copy of the key and of the root password in a password manager.
If the key is lost, log in with the root password on the console (VNC) in the Contabo panel and add a new
key to `/root/.ssh/authorized_keys` and the everyday user's `~/.ssh/authorized_keys`.

Day-to-day commands (logs, restarts, roll back) are in
[self-hosting.md, step 8](../self-hosting.md#8-operating-it).

## Moving to another server

For a bigger server, or if this one is lost. Rehearse first; the old host keeps serving until step 6.

1. **Key login.** `ssh-copy-id root@<server>`, and check that logging in no longer asks for a password.
2. **System setup.** Run [`infra/prod/setup-server.sh`](../../infra/prod/setup-server.sh) as its
   header shows. It ends with a restart.
3. **Copy the settings.** `~/unbiased-beta/.env`, `~/unbiased-beta/models/` and
   `~/.config/rclone/rclone.conf` from the old host, or from your own copies. In the new `.env`,
   set `COMPOSE_PROFILES=` (no tunnel yet) and `SCORER=dummy`, and comment out the AI keys, so
   the rehearsal copy costs nothing.
4. **Move the runner.** Stop and uninstall the old one (`sudo ./svc.sh stop && sudo ./svc.sh uninstall`)
   so only one host takes deploys (where the everyday user has no sudo, as on this server, run both
   as root without `sudo`), then install one on the new server
   ([self-hosting.md, step 4](../self-hosting.md#4-github-actions-runner)). The everyday user
   has no sudo, so run `./svc.sh install <user> && ./svc.sh start` as root. Run the Deploy
   workflow on `main`.
5. **Rehearse the restore.** Copy the newest dump from `BACKUP_REMOTE` and run
   `./restore.sh --check` on it.
6. **Switch.** The site is offline from here to the end of this step, about 10 minutes at 1 MB/s.
   - Old host: `docker compose stop cloudflared api worker jobs`, then `./backup.sh`.
   - Copy the dump over and run `./restore.sh <dump>` on the new server.
   - New server: undo the step 3 changes in `.env`, set `COMPOSE_PROFILES=tunnel`, run
     `docker compose --profile migrate run --rm migrate` and `docker compose up -d`.
   - Check `/api/health` on the public URL. If anything fails, stop `cloudflared` and `jobs` on
     the new server and run `docker compose up -d` on the old one.
7. **Clean up.** Move the backup cron line to the new server
   ([self-hosting.md, step 6](../self-hosting.md#6-off-pc-backups)) and remove it from the old
   host. Run `docker compose stop` there and keep its data for a week.

**Never run the tunnel on two hosts at once.** They share one tunnel token, so Cloudflare would
send each visitor to either copy.
