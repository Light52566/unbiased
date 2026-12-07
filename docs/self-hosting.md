# Hosting the closed beta on your own PC

During the closed beta everything runs on the maintainer's own computer with
Docker: Caddy routes `/api` to the API and everything else to the web app, next to
the Python worker, Postgres 17 + pgvector and Redis. Nothing on the PC is opened to
the internet:

- **Deploys** come from a GitHub Actions runner installed on the PC. It picks up the
  Deploy workflow after each merge to `main`, pulls the new images from GHCR and
  restarts the stack. GitHub never connects in; the runner connects out.
- **The public HTTPS URL** comes from a tunnel: Cloudflare Tunnel (your own domain)
  or Tailscale Funnel (no domain needed, a `*.ts.net` address).
- Phones get JavaScript updates through EAS Update; store builds still come from `release.yml`.

After the beta, the plan is to move the web app to Expo's own hosting (EAS Hosting).

## What the PC needs

- Linux, macOS, or Windows 11 with **WSL 2** (run every command below inside the
  Ubuntu WSL shell on Windows).
- Docker: Docker Engine on Linux, Docker Desktop on macOS/Windows (with WSL
  integration turned on for your Ubuntu distro on Windows).
- 8 GB RAM free for the stack and 50 GB disk. Multilingual embeddings and Postgres are the heavy parts.
- It has to stay on: turn off sleep and hibernation while plugged in.
- Upload speed is what beta users feel; 20 Mbit/s or more is comfortable for a small beta.

## 1. Start Docker at boot

- **Linux:** `sudo systemctl enable --now docker`
- **Docker Desktop:** Settings › General › *Start Docker Desktop when you sign in*.
  On Windows also set your account to sign in automatically, or the stack waits
  until you log in.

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

1. Install Tailscale on the PC and sign in. In the admin console, enable HTTPS and Funnel for the device.
2. In `.env`, set `COMPOSE_PROFILES=` and `TUNNEL_TOKEN=` (both empty).
3. Run `tailscale funnel --bg 8080`. The command prints the public `https://<pc-name>.<tailnet>.ts.net` URL.

Either way, the URL you get is `PUBLIC_URL` below.

## 4. GitHub Actions runner on the PC

1. Repo › Settings › Actions › Runners › **New self-hosted runner**. Pick the OS
   (Linux on Windows/WSL) and run the download and `config.sh` commands it shows, inside `~/actions-runner`.
2. When `config.sh` asks for labels, add **`unbiased-beta`**.
3. Install it as a service so it starts at boot: `sudo ./svc.sh install && sudo ./svc.sh start`
   (macOS: `./svc.sh install && ./svc.sh start`).
4. The runner user must be able to run Docker: on Linux, `sudo usermod -aG docker $USER`, then log out and back in.

## 5. GitHub settings

Repo › Settings › Environments › **beta** › add variables:

| Variable | Value |
|---|---|
| `BETA_RUNNER` | `true`, which turns the deploy on (leave it unset until step 4 is done) |
| `PUBLIC_URL` | the tunnel URL, e.g. `https://beta.yourdomain.com` |
| `BETA_DIR` | optional, defaults to `~/unbiased-beta` |
| `RUN_MIGRATIONS` | `true` once the API image ships migrations (#78) |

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

# nightly at 03:30
( crontab -l 2>/dev/null; echo "30 3 * * * $HOME/unbiased-beta/backup.sh >> $HOME/unbiased-beta/backups/backup.log 2>&1" ) | crontab -
```

On Windows/WSL, cron only runs while WSL is running. Either keep a WSL shell open
or create a Task Scheduler task that runs `wsl -e bash -lc ~/unbiased-beta/backup.sh` daily.

Restore: `gunzip -c backups/unbiased-<date>.sql.gz | docker compose exec -T postgres psql -U unbiased unbiased`.

## 7. Operating it

```bash
cd ~/unbiased-beta
docker compose ps                         # what is running
docker compose logs -f api worker         # logs
docker compose --env-file .env --env-file .deploy.env up -d   # restart the deployed build
IMAGE_TAG=<older-sha> docker compose up -d                       # roll back to an earlier build
```

`.deploy.env` records the build the last deploy started. A plain `docker compose up -d`
uses the `:main` images, which are the latest merge.

Redis and Postgres have no published ports. Caddy only listens on `127.0.0.1:8080`, so only the tunnel can reach it.
If a deploy fails partway, the old containers keep running.
