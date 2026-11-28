#!/usr/bin/env bash
# Откат на предыдущую версию программы (docs/28, «Откат»).
#   bash scripts/rollback.sh            — вернуть образы версии из .previous-version
# Если обновление применило миграции, прежняя версия может быть несовместима с изменённой базой.
# Тогда НЕ запускать её на этой базе: сначала восстановить копию до обновления в отдельную базу
# (scripts/restore-to-new-db.sh), проверить её и только после этого переключить программу (docs/28).
set -euo pipefail
# Сценарий переключает файлы программы (git checkout), в том числе самого себя. Bash читает сценарий по ходу
# выполнения, поэтому он сначала копирует себя во временный файл и выполняется из копии (стенд 14.11.2026).
if [ -z "${MARS_SELF_COPY:-}" ]; then
  SELF=$(mktemp); cp "$0" "$SELF"
  MARS_SELF_COPY="$SELF" MARS_DEPLOY_DIR="$(cd "$(dirname "$0")/.." && pwd)" exec bash "$SELF" "$@"
fi
trap 'rm -f "$MARS_SELF_COPY"' EXIT
cd "$MARS_DEPLOY_DIR"
PREV=$(cat .previous-version 2>/dev/null || true)
[ -n "$PREV" ] || { echo "Нет .previous-version — откатывать не на что"; exit 1; }
CUR=$(grep '^APP_VERSION=' .env | cut -d= -f2)
MIGR_NOW=$(ls ../apps/server/drizzle/*.sql | wc -l)
MIGR_PREV=$(git -C .. ls-tree --name-only "$PREV" apps/server/drizzle/ | grep -c '\.sql$')
if [ "$MIGR_NOW" != "$MIGR_PREV" ]; then
  echo "Версия $CUR содержит миграции, которых нет в $PREV ($MIGR_PREV → $MIGR_NOW)."
  echo "Запуск $PREV на изменённой базе не проверен на совместимость — остановлено."
  echo "Порядок: bash scripts/restore-to-new-db.sh <копия до обновления> → проверка → решение владельца (docs/28)."
  exit 1
fi
git -C .. checkout --quiet "$PREV"
sed -i "s/^APP_VERSION=.*/APP_VERSION=$PREV/" .env
docker compose up -d app web backup
echo "Откат на $PREV выполнен. Проверка: bash scripts/status.sh"
