#!/usr/bin/env bash
# Восстановление копии в ОТДЕЛЬНУЮ новую базу (рабочая не меняется и не удаляется), docs/28.
#   bash scripts/restore-to-new-db.sh latest [--tag app]          — последняя независимая копия базы (direct);
#                                                                  с --tag app — последняя копия программы
#   bash scripts/restore-to-new-db.sh <id снимка> [--file <имя>]  — конкретный снимок (и файл внутри снимка копий программы)
#   bash scripts/restore-to-new-db.sh --list                      — снимки: номер записи, дата, источник, отметки
#   --yes — без вопроса (без терминала обязательно)
# До восстановления показываются дата, источник и база выбранной копии. Если «последняя» копия неоднозначна
# (часы сервера сбивались, docs/31 Д16) — сценарий останавливается, ничего не создаёт и предлагает выбрать id снимка.
# Результат: база mars_paper_restore_<время> и её проверка. Переключение программы на неё — только решением
# владельца: в deploy/.env поменять DB_NAME, затем docker compose up -d app (см. docs/28 «Откат после миграций»).
set -euo pipefail
cd "$(dirname "$0")/.."
SNAP=latest; TAG=""; FILE=""; YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --list) docker compose exec -T backup snapshots.sh list --last 30; exit 0;;
    --tag) TAG=$2; shift 2;;
    --file) FILE=$2; shift 2;;
    --yes) YES=1; shift;;
    -*) echo "неизвестный параметр $1"; exit 2;;
    *) SNAP=$1; shift;;
  esac
done
# «Последняя» без --tag — независимая копия базы (direct): один файл в снимке, порядок по номеру записи (Д16).
[ "$SNAP" = latest ] && [ -z "$TAG" ] && TAG=direct
TARGET="mars_paper_restore_$(date +%Y%m%d%H%M%S)"
W="/tmp/restore-$TARGET"
cleanup() { docker compose exec -T -e W="$W" backup sh -c 'rm -rf "$W"' >/dev/null 2>&1 || true; }
trap cleanup EXIT

args=(fetch "$SNAP" "$W"); [ -n "$TAG" ] && args+=(--tag "$TAG"); [ -n "$FILE" ] && args+=(--file "$FILE")
rc=0; docker compose exec -T backup snapshots.sh "${args[@]}" </dev/null || rc=$?
[ "$rc" = 0 ] || { [ "$rc" = 3 ] || echo "Копия не выбрана (код $rc) — ничего не создано."; exit "$rc"; }

echo "   будет создана: новая база $TARGET (рабочая база не меняется)"
if [ "$YES" != 1 ]; then
  if [ -t 0 ]; then
    read -r -p "Восстановить эту копию в новую базу? Введите «да»: " a
    [ "$a" = "да" ] || { echo "Отменено — ничего не создано."; exit 1; }
  else
    echo "Без терминала нужен параметр --yes — ничего не создано."; exit 2
  fi
fi

docker compose exec -T -e W="$W" -e TARGET="$TARGET" backup sh -euc '
  FILE=$(cat "$W/SELECTED")
  createdb -O "$DB_APP_USER" -T template0 "$TARGET"
  pg_restore --no-owner --role "$DB_APP_USER" --exit-on-error --single-transaction -d "$TARGET" "$FILE"
  psql -At -d "$TARGET" -c "revoke all on database \"$TARGET\" from public"
  echo "Восстановлено в $TARGET из $(basename "$FILE")"
  echo "таблиц: $(psql -At -d "$TARGET" -c "select count(*) from information_schema.tables where table_schema = '\''public'\''")"
  echo "миграций: $(psql -At -d "$TARGET" -c "select count(*) from drizzle.__drizzle_migrations")"
  echo "последняя миграция: $(psql -At -d "$TARGET" -c "select created_at from drizzle.__drizzle_migrations order by id desc limit 1")"
  echo "заказов: $(psql -At -d "$TARGET" -c "select count(*) from orders")"' </dev/null
