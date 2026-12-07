# Self-hosting the closed beta

The beta runs on one Linux server you control, with Docker Compose:
Caddy (HTTPS) → web app + API, plus the Python worker, Postgres 17 + pgvector and Redis.
Every merge to `main` builds images, pushes them to GHCR, and the **Deploy** workflow
updates the server over SSH. Phones get JavaScript updates through EAS Update; store
builds still come from `release.yml`.

## 1. Server

- Ubuntu 24.04 or similar, **4 vCPU / 8 GB RAM / 80 GB disk** to start (multilingual
  embeddings and Postgres are the heavy parts). A home server works if ports 80 and 443
  are reachable from the internet.
- A DNS `A` record (for example `beta.yourdomain.com`) pointing at the server.

```bash
# as root on the server
curl -fsSL https://get.docker.com | sh
adduser --disabled-password --gecos "" deploy
usermod -aG docker deploy
mkdir -p /opt/unbiased/backups && chown -R deploy:deploy /opt/unbiased
ufw allow OpenSSH && ufw allow 80,443/tcp && ufw allow 443/udp && ufw enable
```

## 2. Deploy key

On your own computer:

```bash
ssh-keygen -t ed25519 -f unbiased_deploy -N "" -C "github-actions-deploy"
ssh-copy-id -i unbiased_deploy.pub deploy@<server>
ssh-keyscan -H <server> > known_hosts.txt
```

## 3. Server secrets

```bash
# as deploy on the server
cd /opt/unbiased
nano .env    # copy infra/prod/.env.example and fill in DOMAIN, POSTGRES_PASSWORD, API keys
chmod 600 .env
```

## 4. GitHub settings

Repo › Settings › Environments › **beta** (created on the first deploy, or create it now):

| Kind | Name | Value |
|---|---|---|
| Secret | `DEPLOY_HOST` | server IP or hostname |
| Secret | `DEPLOY_USER` | `deploy` |
| Secret | `DEPLOY_SSH_KEY` | contents of `unbiased_deploy` (the private key) |
| Secret | `DEPLOY_KNOWN_HOSTS` | contents of `known_hosts.txt` |
| Variable | `PUBLIC_URL` | `https://beta.yourdomain.com` |
| Variable | `RUN_MIGRATIONS` | `true` once the API image ships migrations |

Optional: protect the **beta** environment with yourself as required reviewer so every
deploy waits for a click.

## 5. Operating it

```bash
cd /opt/unbiased
docker compose ps                     # what is running
docker compose logs -f api worker     # logs
IMAGE_TAG=<older-sha> docker compose up -d   # roll back to an earlier build
# without IMAGE_TAG, compose uses the :main images (the latest merge)
```

Backups: see the "database backups and a restore drill" issue; until then, run
`docker compose exec postgres pg_dump -U unbiased unbiased | gzip > backups/$(date +%F).sql.gz`
from a daily cron.

Redis has no password: it is only reachable inside the compose network (no published ports).

## Later

Outside the closed beta, the same images can move to a managed host; only the
`server` job in `deploy.yml` changes.
