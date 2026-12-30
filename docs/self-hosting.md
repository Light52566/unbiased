# Hosting the closed beta

> The beta moved from the maintainer's PC to a rented server on 2026-12-27. See
> [runbooks/cloud-server.md](runbooks/cloud-server.md) for the server and for moving to another
> one. The steps below set up the same stack on a PC, and steps 2 to 8 apply to both.

During the closed beta everything runs on one computer with
Docker: Caddy routes `/api` to the API and everything else to the web app, next to
the Python worker, Postgres 17 + pgvector and Redis. Nothing in the stack is
opened to the internet:

- **Deploys** come from a GitHub Actions runner installed on the PC. It picks up the
  Deploy workflow after each merge to `main`, pulls the new images from GHCR and
  restarts the stack. GitHub never connects in; the runner connects out.
- **The public HTTPS URL** comes from a tunnel: Cloudflare Tunnel (your own domain)
  or Tailscale Funnel (no domain needed, a `*.ts.net` address).
- Phones get JavaScript updates through EAS Update; store builds still come from `release.yml`.

The open beta stays on this setup, web app included
([decision 0005](decisions/0005-open-beta-hosting.md)).

## What the PC needs

- Windows 11 with **Ubuntu on WSL 2** (what the beta ran on until 2026-12-27), or Linux or macOS. On Windows, run
  every command below in the Ubuntu shell unless it says PowerShell.
- Docker Engine inside Ubuntu on WSL and on Linux, or Docker Desktop on macOS.
- 8 GB RAM free for the stack and 50 GB disk. Multilingual embeddings and Postgres are the heavy parts.
- It has to stay on: turn off sleep and hibernation while plugged in.
- Upload speed is what beta users feel; 20 Mbit/s or more is comfortable for a small beta.

## 1. Start Docker at boot

### Windows 11 + Ubuntu on WSL 2

Run Docker Engine *inside* Ubuntu rather than Docker Desktop. Docker Desktop only
starts after you sign in to Windows, and the steps below bring everything up at
boot without anyone signing in.

1. **systemd on** (the default for Ubuntu installed with `wsl --install`): check that
   `/etc/wsl.conf` contains

   ```ini
   [boot]
   systemd=true
   ```

   If you had to add it, run `wsl --shutdown` in PowerShell and reopen Ubuntu.
2. **Docker Engine in Ubuntu:**

   ```bash
   curl -fsSL https://get.docker.com | sudo sh
   sudo usermod -aG docker $USER      # then close and reopen the Ubuntu window
   sudo systemctl enable --now docker
   ```

   If Docker Desktop is installed, turn off its WSL integration for Ubuntu
   (Settings › Resources › WSL integration), or quit Docker Desktop, so the two don't clash.
3. **Keep WSL running from boot.** systemd services alone do not keep WSL alive. WSL
   stops shortly after the last Windows process using it exits
   ([Microsoft docs](https://learn.microsoft.com/en-us/windows/wsl/systemd)). Create a
   Task Scheduler task that holds it open. In PowerShell **as Administrator**, using
   your Windows password:

   ```powershell
   $a = New-ScheduledTaskAction -Execute "wsl.exe" -Argument "-d Ubuntu --exec sleep infinity"
   $t = New-ScheduledTaskTrigger -AtStartup
   $s = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
   Register-ScheduledTask -TaskName "Unbiased beta (WSL keep-alive)" -Action $a -Trigger $t -Settings $s -User "$env:USERNAME" -Password (Read-Host "Windows password") -RunLevel Highest
   ```

   After a reboot, run `wsl -l -v` in PowerShell. It should list Ubuntu as Running before you sign in to Ubuntu.
4. **No sleep:** Settings › System › Power › set *Sleep* to *Never* when plugged in.
   Windows Update restarts are fine, because everything above comes back on its own.

### Linux or macOS

- **Linux:** `sudo systemctl enable --now docker`
- **macOS (Docker Desktop):** Settings › General › *Start Docker Desktop when you sign in*,
  and sign in automatically.

All services use `restart: unless-stopped`, so they come back by themselves once Docker is up.

## 2. Stack folder and secrets

```bash
mkdir -p ~/unbiased-beta/backups
cd ~/unbiased-beta
cp <your clone>/infra/prod/.env.example .env
nano .env        # POSTGRES_PASSWORD (openssl rand -hex 24), API keys, tunnel settings
chmod 600 .env
```

## 3. Public URL (pick one)

**A. Cloudflare Tunnel** (needs a domain whose DNS is on Cloudflare, free plan is fine)

1. Cloudflare dashboard › Zero Trust › Networks › Tunnels › Create a tunnel › Cloudflared.
2. Copy the token into `.env` as `TUNNEL_TOKEN`, keep `COMPOSE_PROFILES=tunnel`.
3. Add a public hostname, for example `beta.yourdomain.com`, with service `http://caddy:80`.

The `cloudflared` container in the stack runs the tunnel.

**B. Tailscale Funnel** (no domain)

1. Install Tailscale on the PC and sign in. On Windows, install the normal Windows app: it runs
   as a service at boot and reaches the stack through WSL's `localhost` forwarding. In the
   admin console, enable HTTPS and Funnel for the device.
2. In `.env`, set `COMPOSE_PROFILES=` and `TUNNEL_TOKEN=` (both empty).
3. Run `tailscale funnel --bg 8080` (in PowerShell on Windows). The command prints the public
   `https://<pc-name>.<tailnet>.ts.net` URL.

On WSL, Cloudflare Tunnel is the simpler choice, because it runs inside the stack and needs nothing on the Windows side.

Either way, the URL you get is `PUBLIC_URL` below.

**Visitor IPs.** Rate limits (e.g. on `POST /sources`) are per visitor IP, so Caddy must
pass the visitor's IP to the API rather than the tunnel's. Caddy has one listener per
tunnel. `caddy:80` is for cloudflared and reads `CF-Connecting-IP`, which Cloudflare's edge
always overwrites. `127.0.0.1:8080` is for Tailscale Funnel and reads the last
`X-Forwarded-For` hop, which tailscaled sets. Caddy then sends that IP to the API as the
only `X-Forwarded-For` value, and the API, started with `TRUST_PROXY=1` by `compose.yml`,
uses it as the client's key. A visitor's own `X-Forwarded-For` or `CF-Connecting-IP` header
cannot change the key. This only holds while the API has no published port, so keep it that
way. To check the Caddy side, run `infra/prod/check-client-ip.sh` (needs Docker).

## 4. GitHub Actions runner

1. Repo › Settings › Actions › Runners › **New self-hosted runner**. Pick **Linux** (also on
   Windows, because the runner lives in Ubuntu) and run the download and `config.sh` commands it shows, inside `~/actions-runner`.
2. When `config.sh` asks for labels, add **`unbiased-beta`**.
3. Install it as a service so it starts at boot: `sudo ./svc.sh install && sudo ./svc.sh start`
   (macOS: `./svc.sh install && ./svc.sh start`).
4. The runner user must be able to run Docker: on Linux, `sudo usermod -aG docker $USER`, then log out and back in.

## 5. GitHub settings

Repo › Settings › Environments › **beta** › add variables:

| Variable | Value |
|---|---|
| `BETA_RUNNER` | `true`, which turns the deploy on (leave it unset until step 4 is done) |
| `PUBLIC_URL` | the tunnel URL, e.g. `https://beta.yourdomain.com`. Also add it as a repository variable (Settings › Secrets and variables › Actions › Variables) so PR previews can reach the API |
| `BETA_DIR` | optional, defaults to `~/unbiased-beta` |
| `RUN_MIGRATIONS` | `true` to apply database migrations on every deploy (see below) |

**When to set `RUN_MIGRATIONS=true`:** set it before the first deploy that should
create the tables, and leave it on. Before restarting the stack, each deploy then runs
`docker compose --profile migrate run --rm migrate`, which runs `node db/dist/migrate.js`
inside the new API image and applies only the migrations Postgres doesn't have yet.
It then runs `node db/dist/seed.js`, which loads the curated sources (`data/sources/`,
shipped in the API image), the bias axes and the categories. Without the seed the worker has no sources
to fetch and the feed stays empty (#334). Both steps are idempotent, so running them when
nothing changed is harmless.
If a migration or the seed fails, the deploy stops and the old containers keep running.
The seed is an upsert, so every deploy resets curated sources to what the YAML files say:
hand edits to curated rows in the beta database are undone on the next deploy. Change the
YAML instead.
Turn it off only if you want to apply migrations by hand (run the same command in `BETA_DIR`).

**One-off: normalise user-added source URLs (#250).** Sources added through
`POST /sources` before #240 may have a raw site URL (e.g. a trailing slash), so
re-adding them would create duplicates. From a checkout with `DATABASE_URL` pointing
at the database, run `pnpm --filter @unbiased/db sources:backfill-urls -- --dry-run` to see
the report, then without `--dry-run` to apply it. It is safe to repeat. Rows that would
collide with another row's URL, or that do not parse, are listed and left unchanged.

No deploy secrets are needed: the runner already lives on the PC, and the image pull
uses the job's own short-lived GitHub token.

## 6. Off-PC backups

`backup.sh` (copied next to `compose.yml` on every deploy) dumps the database to
`backups/`, keeps 14 days, and copies them off the PC with rclone when
`BACKUP_REMOTE` is set in `.env`.

```bash
# once: install rclone and connect a cloud drive (Google Drive, OneDrive, Backblaze B2, ...)
sudo apt install rclone   # or: brew install rclone
rclone config             # create a remote, e.g. "gdrive"
# in .env: BACKUP_REMOTE=gdrive:unbiased-backups

# every hour at :30; makes one backup a day, at 03:30 or as soon as the PC is back on after that
( crontab -l 2>/dev/null | grep -v 'unbiased-beta/backup.sh'; echo "30 * * * * $HOME/unbiased-beta/backup.sh --if-due >> $HOME/unbiased-beta/backups/backup.log 2>&1" ) | crontab -
```

The command replaces an older `30 3 * * *` line, which skipped the night whenever the PC was
off at 03:30. `--if-due` does nothing when today's backup exists. If the newest backup is
older than 36 hours and a new one fails, it writes a `WARNING` to `backups/backup.log` and, with
`SENTRY_DSN` set in `.env` (step 7), sends an error to Sentry once a day. Nothing can warn while
the PC is off.

On WSL, cron runs as a systemd service (`sudo systemctl enable --now cron`), and the
keep-alive task from step 1 keeps it running.

Restore with `./restore.sh backups/unbiased-<date>.sql.gz` (also copied on every deploy).
`./restore.sh --check <file>` is the no-downtime drill: it loads the backup into a scratch
database, compares row counts with the live one and drops it. Run it once a month and after
changing the backup setup; the steps and the drill log are in
[docs/runbooks/database-restore.md](runbooks/database-restore.md).

## 7. Error tracking

The API and the worker report unhandled errors to [Sentry](https://sentry.io) when
`SENTRY_DSN` is set in `.env` (create a Node.js or Python project there and copy its DSN; one
project for both is fine, each event carries a `service` tag). Every event carries the
release and a `commit` tag with the git sha of the image that threw it. No request bodies,
headers, query strings, local variables or user info are sent. Check it once after setting
the DSN: `docker compose exec worker python -c "import sentry_sdk; from worker.monitoring import init_monitoring; init_monitoring('check'); sentry_sdk.capture_message('setup check'); sentry_sdk.flush()"`
and the message shows up in the project's Issues.

LLM spend per day and model is on the admin dashboard (`/admin`).

## 8. Operating it

```bash
cd ~/unbiased-beta
docker compose ps                         # what is running
docker compose logs -f api worker jobs    # logs (jobs = feed fetching)
docker compose up -d                      # restart (or recreate) the deployed build
docker compose restart api                # restart one service, same build
IMAGE_TAG=<older-sha> docker compose up -d   # roll back to an earlier build (needs that image locally or a ghcr.io login)
```

The `jobs` service runs the arq job runner (`arq worker.jobs.WorkerSettings`) from the
worker image. It fetches the feeds every few minutes (and once at startup), then embeds
the new articles; the `worker` service only serves the HTTP API on :8000. If the feed
stays empty after a deploy, check `docker compose logs jobs`. The job runner serves no
HTTP, so its health check is off and `docker compose ps` shows it without a health status.
It shares the `hf-cache` volume with `worker`, so BGE-M3 downloads once.

**Manual restarts.** Each deploy records the build it started in a block at the end of
`.env`, between `# >>> deployed build …` and `# <<< deployed build <<<` (`IMAGE_OWNER`
and `IMAGE_TAG`). Compose reads `.env` on its own, so a plain `docker compose up -d` in
`~/unbiased-beta` (after a reboot, a `.env` edit or `docker compose down`) recreates the
containers on the deployed tag from the local images, with no registry login. The next
deploy rewrites only that block: keep your own keys above it, and don't edit inside it.
A roll back with `IMAGE_TAG=<older-sha>` on the command line lasts until the next plain
`docker compose up -d` or deploy. Deploys before
#582 wrote `.deploy.env` instead; the next deploy deletes it.

Redis and Postgres have no published ports. Caddy is only published on `127.0.0.1:8080` (plus `caddy:80` inside the compose network for cloudflared), so only the tunnel can reach it.
If a deploy fails partway, the old containers keep running. While the PC is off, merges wait: the deploy job starts when the runner comes back online (GitHub cancels jobs that wait in the queue for more than 24 hours).
