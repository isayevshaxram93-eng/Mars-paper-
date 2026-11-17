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

# verify.sh [direct|app] [id снимка]. Без id — «последняя» копия; выбор проверяет snapshots.sh (Д16): если из-за
# сбоя часов «последняя» неоднозначна, проверка не выполняется и считается неудачной — до выбора снимка по id.
TAG="${1:-direct}"; SNAP="${2:-latest}"
if [ "$SNAP" = latest ] && [ "$(restic snapshots --json --host mars-paper --tag "$TAG" 2>/dev/null | jq length 2>/dev/null)" = 0 ]; then TAG=""; fi
rc=0; snapshots.sh fetch "$SNAP" "$TMP" ${TAG:+--tag "$TAG"} || rc=$?
[ "$rc" = 3 ] && fail "«последняя» копия неоднозначна (часы сервера сбивались) — проверка по id: verify.sh ${TAG:-direct} <id>"
[ "$rc" = 0 ] || fail "не удалось скачать или проверить копию из хранилища"
FILE=$(cat "$TMP/SELECTED")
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
