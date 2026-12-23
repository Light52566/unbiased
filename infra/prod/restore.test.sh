#!/usr/bin/env bash
# Tests for infra/prod/restore.sh against a throwaway pgvector container (needs Docker).
# Runs the backup.sh tests first. Run: bash infra/prod/restore.test.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
bash "$here/backup.test.sh"  # here because CI runs this file; needs no Docker
command -v docker >/dev/null && docker info >/dev/null 2>&1 || { echo "skip: no Docker"; exit 0; }

tmp=$(mktemp -d)
pg="restore-test-$$"
trap 'docker rm -f "$pg" >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT
docker run -d --name "$pg" -e POSTGRES_USER=unbiased -e POSTGRES_PASSWORD=unbiased \
  -e POSTGRES_DB=unbiased pgvector/pgvector:pg17 >/dev/null
for _ in $(seq 60); do
  docker exec "$pg" psql -U unbiased -d unbiased -c 'SELECT 1' >/dev/null 2>&1 && break
  sleep 1
done

# The script runs from a copy of the stack folder, like on the PC.
cp "$here/restore.sh" "$tmp/"
mkdir "$tmp/backups"
export PSQL="docker exec -i $pg psql -U unbiased" COMPOSE="echo compose"
sql() { docker exec -i "$pg" psql -U unbiased -d unbiased -X -q -At -v ON_ERROR_STOP=1 "$@"; }
dump() { docker exec "$pg" pg_dump -U unbiased --no-owner unbiased | gzip >"$1"; }
articles() { sql -c 'SELECT count(*) FROM articles'; }

fail=0
check() { # <name> <condition...>
  local name="$1"; shift
  if "$@"; then echo "ok   $name"; else echo "FAIL $name"; fail=1; fi
}

sql <<'SQL'
CREATE EXTENSION vector;
CREATE TABLE sources (id int PRIMARY KEY, name text NOT NULL);
CREATE TABLE articles (id int PRIMARY KEY, source_id int REFERENCES sources (id),
  title text NOT NULL, embedding vector(3));
-- Names that sort differently with and without underscores (en_US vs C collation).
CREATE TABLE article_scores (article_id int REFERENCES articles (id), score real);
CREATE TABLE "articlesx" (id int);
CREATE INDEX ON articles USING hnsw (embedding vector_cosine_ops);
INSERT INTO sources VALUES (1, 'Anadolu Ajansı'), (2, 'Le Monde');
INSERT INTO articles SELECT g, 1 + g % 2, 'Başlık ' || g, '[1,2,3]' FROM generate_series(1, 50) g;
INSERT INTO article_scores SELECT g, 0.5 FROM generate_series(1, 7) g;
SQL
good="$tmp/backups/unbiased-2026-12-15.sql.gz"
dump "$good"

out=$("$tmp/restore.sh" --check "$good")
check "--check passes on a good backup" grep -q 'check passed' <<<"$out"
check "--check shows backup and live counts" grep -Eq '^articles +50 +50$' <<<"$out"
check "for every table, whatever the collation" grep -Eq '^article_scores +7 +7$' <<<"$out"
check "with no missing live counts" bash -c '! grep -Eq " -$" <<<"$1"' _ "$out"
check "--check leaves no scratch database" [ "$(sql -c "SELECT count(*) FROM pg_database WHERE datname = 'unbiased_restore'")" = 0 ]
check "--check leaves the services alone" bash -c '! grep -q "^compose" <<<"$1"' _ "$out"

head -c 300 "$good" >"$tmp/backups/cut.sql.gz"
check "a cut gzip file is refused" bash -c '! "$1" "$2" 2>/dev/null' _ "$tmp/restore.sh" "$tmp/backups/cut.sql.gz"
gunzip -c "$good" | head -n 40 | gzip >"$tmp/backups/short.sql.gz"
sql -c 'DELETE FROM articles WHERE id > 40'
check "a dump cut short is refused" bash -c '! "$1" "$2" >/dev/null 2>&1' _ "$tmp/restore.sh" "$tmp/backups/short.sql.gz"
check "and the live data is untouched" [ "$(articles)" = 40 ]

# Cut right before the articles data: every statement left is whole, so it would load cleanly.
gunzip -c "$good" | sed '/^COPY public\.articles /,$d' | gzip >"$tmp/backups/boundary.sql.gz"
docker exec "$pg" createdb -U unbiased boundary
check "the cut dump still loads without an error" bash -c \
  'gunzip -c "$1" | docker exec -i "$2" psql -U unbiased -d boundary -X -q -v ON_ERROR_STOP=1 >/dev/null 2>&1' \
  _ "$tmp/backups/boundary.sql.gz" "$pg"
docker exec "$pg" dropdb -U unbiased boundary
check "a dump cut at a statement boundary is refused" bash -c '! "$1" --check "$2" >/dev/null 2>&1' _ "$tmp/restore.sh" "$tmp/backups/boundary.sql.gz"

# Make the second rename (scratch -> unbiased) fail, after the services are stopped and the
# live database is renamed.
cat >"$tmp/psql-fail-swap" <<EOF
#!/usr/bin/env bash
for a in "\$@"; do
  case "\$a" in *"unbiased_restore RENAME TO unbiased") echo "ERROR: simulated" >&2; exit 1 ;; esac
done
exec docker exec -i $pg psql -U unbiased "\$@"
EOF
chmod +x "$tmp/psql-fail-swap"
rc=0; out=$(PSQL="$tmp/psql-fail-swap" "$tmp/restore.sh" "$good" 2>&1) || rc=$?
check "a failed rename fails the restore" [ "$rc" != 0 ]
check "but starts the services again" grep -q '^compose start api worker jobs' <<<"$out"
check "on the old database, back under its name" [ "$(articles)" = 40 ]
check "with no database left behind" [ "$(sql -c "SELECT count(*) FROM pg_database WHERE datname LIKE 'unbiased_%'")" = 0 ]

out=$("$tmp/restore.sh" "$good")
check "restore brings the rows back" [ "$(articles)" = 50 ]
check "with the vector index" [ "$(sql -c "SELECT count(*) FROM pg_indexes WHERE tablename = 'articles' AND indexdef LIKE '%hnsw%'")" = 1 ]
check "keeps the old database" [ "$(sql -c "SELECT count(*) FROM pg_database WHERE datname LIKE 'unbiased_before_%'")" = 1 ]
check "stops the services first" grep -q '^compose stop api worker jobs' <<<"$out"
check "and starts them again" grep -q '^compose start api worker jobs' <<<"$out"
check "no usage without a file" bash -c '! "$1" --check 2>/dev/null' _ "$tmp/restore.sh"

exit "$fail"
