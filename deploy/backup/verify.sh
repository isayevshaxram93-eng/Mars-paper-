#!/bin/sh
# Проверка восстановления (docs/28): последняя копия из ОТДЕЛЬНОГО хранилища скачивается, восстанавливается
# во временную базу на том же сервере PostgreSQL, проверяются таблицы, журнал миграций и учётные записи,
# временная база удаляется. Рабочая база не затрагивается.
set -eu
# Предел времени операции restic: недоступное хранилище не должно останавливать службу копий (стенд 14.11.2026).
restic() { timeout "${RESTIC_TIMEOUT_S:-1800}" /usr/bin/restic "$@"; }
STATE=/state
mkdir -p "$STATE"
stamp() { date +%Y-%m-%dT%H:%M:%S%z; }
log() { echo "[$(stamp)] verify: $*"; }
result() { printf '%s %s %s\n' "$(stamp)" "$1" "$2" > "$STATE/last-verify.txt"; }
ping() { [ -n "${PING_URL:-}" ] && curl -fsS -m 10 "$PING_URL$1" >/dev/null 2>&1 || true; }
TMP=/tmp/verify
TARGET="mars_verify_$(date +%Y%m%d%H%M%S)"
cleanup() { dropdb --if-exists "$TARGET" >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT
fail() { log "ОШИБКА: $1"; result FAILED "$1"; ping /fail; exit 1; }

rm -rf "$TMP" && mkdir -p "$TMP"
TAG="${1:-direct}"
restic restore latest --tag "$TAG" --host mars-paper --target "$TMP" >/dev/null 2>&1 \
  || restic restore latest --host mars-paper --target "$TMP" >/dev/null \
  || fail "не удалось скачать копию из хранилища"
FILE=$(find "$TMP" -name '*.dump' | sort | tail -n 1)
[ -n "$FILE" ] || fail "в копии нет файла .dump"
if [ -f "$FILE.sha256" ]; then
  (cd "$(dirname "$FILE")" && sha256sum -c "$(basename "$FILE").sha256" >/dev/null) || fail "контрольная сумма не совпала"
fi
createdb -O "$DB_APP_USER" -T template0 "$TARGET" || fail "createdb"
pg_restore --no-owner --role "$DB_APP_USER" --exit-on-error --single-transaction -d "$TARGET" "$FILE" || fail "pg_restore"
TABLES=$(psql -At -d "$TARGET" -c "select count(*) from information_schema.tables where table_schema = 'public'")
MIGR=$(psql -At -d "$TARGET" -c "select count(*) from drizzle.__drizzle_migrations")
USERS=$(psql -At -d "$TARGET" -c "select count(*) from users")
LIVE_MIGR=$(psql -At -d "$DB_NAME" -c "select count(*) from drizzle.__drizzle_migrations")
[ "$TABLES" -gt 0 ] && [ "$MIGR" -gt 0 ] || fail "в восстановленной базе нет таблиц или миграций"
[ "$MIGR" = "$LIVE_MIGR" ] || log "внимание: в копии $MIGR миграций, в рабочей базе $LIVE_MIGR (копия сделана до обновления?)"
log "копия $(basename "$FILE") восстанавливается: таблиц $TABLES, миграций $MIGR, учётных записей $USERS"
result OK "$(basename "$FILE") tables=$TABLES migrations=$MIGR users=$USERS"
ping ""
