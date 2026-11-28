#!/usr/bin/env bash
# Восстановление копии в ОТДЕЛЬНУЮ новую базу (рабочая не меняется и не удаляется), docs/28.
#   bash scripts/restore-to-new-db.sh latest             — последняя копия из хранилища
#   bash scripts/restore-to-new-db.sh <id снимка restic> — конкретный снимок (список: docker compose exec backup restic snapshots)
# Результат: база mars_paper_restore_<время> и её проверка. Переключение программы на неё — только решением
# владельца: в deploy/.env поменять DB_NAME, затем docker compose up -d app (см. docs/28 «Откат после миграций»).
set -euo pipefail
cd "$(dirname "$0")/.."
SNAP="${1:-latest}"
TARGET="mars_paper_restore_$(date +%Y%m%d%H%M%S)"
docker compose exec -T -e SNAP="$SNAP" -e TARGET="$TARGET" backup sh -euc '
  rm -rf /tmp/r && mkdir -p /tmp/r
  restic restore "$SNAP" --host mars-paper --target /tmp/r >/dev/null
  FILE=$(find /tmp/r -name "*.dump" | sort | tail -n 1)
  [ -n "$FILE" ] || { echo "в снимке нет .dump"; exit 1; }
  createdb -O "$DB_APP_USER" -T template0 "$TARGET"
  pg_restore --no-owner --role "$DB_APP_USER" --exit-on-error --single-transaction -d "$TARGET" "$FILE"
  psql -At -d "$TARGET" -c "revoke all on database \"$TARGET\" from public"
  echo "Восстановлено в $TARGET из $(basename "$FILE")"
  echo "таблиц: $(psql -At -d "$TARGET" -c "select count(*) from information_schema.tables where table_schema = '\''public'\''")"
  echo "миграций: $(psql -At -d "$TARGET" -c "select count(*) from drizzle.__drizzle_migrations")"
  echo "последняя миграция: $(psql -At -d "$TARGET" -c "select created_at from drizzle.__drizzle_migrations order by id desc limit 1")"
  echo "заказов: $(psql -At -d "$TARGET" -c "select count(*) from orders")"
  rm -rf /tmp/r'
