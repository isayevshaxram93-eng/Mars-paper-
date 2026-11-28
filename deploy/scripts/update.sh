#!/usr/bin/env bash
# Обновление до версии (тег Git): bash scripts/update.sh v1.1.0 [--images <архив проверенных образов из комплекта>]
# Порядок (docs/28): проверка → копия в хранилище → сборка новой версии → миграции → перезапуск → проверка.
# Рабочая база не очищается и не заменяется. Прежние образы остаются для отката (scripts/rollback.sh).
# С --images образы берутся из архива (scripts/images.sh: проверка суммы и состава) и не собираются на сервере.
# Если образы этой версии уже есть на сервере, сборка тоже пропускается.
set -euo pipefail
# Сценарий переключает файлы программы (git checkout), в том числе самого себя. Bash читает сценарий по ходу
# выполнения, поэтому он сначала копирует себя во временный файл и выполняется из копии (стенд 14.11.2026).
if [ -z "${MARS_SELF_COPY:-}" ]; then
  SELF=$(mktemp); cp "$0" "$SELF"
  MARS_SELF_COPY="$SELF" MARS_DEPLOY_DIR="$(cd "$(dirname "$0")/.." && pwd)" exec bash "$SELF" "$@"
fi
trap 'rm -f "$MARS_SELF_COPY"' EXIT
cd "$MARS_DEPLOY_DIR"
NEW="${1:?Укажите версию (тег Git), например v1.1.0}"; shift
IMAGES=""
while [ $# -gt 0 ]; do case "$1" in --images) IMAGES="${2:?}"; IMAGES="$(cd "$(dirname "$IMAGES")" && pwd)/$(basename "$IMAGES")"; shift 2;; *) echo "Неизвестный параметр: $1"; exit 1;; esac; done
OLD=$(grep '^APP_VERSION=' .env | cut -d= -f2)
if [ "$(sed -n 's/^INSTALL_STATE=//p' .install-state 2>/dev/null | tail -n1)" = prepare ]; then
  echo "Установка не завершена (режим подготовки, копии не настроены) — обновление остановлено. Сначала: bash scripts/finish-install.sh"; exit 1
fi
git -C .. fetch --tags --quiet
git -C .. rev-parse -q --verify "refs/tags/$NEW" >/dev/null || { echo "Нет тега $NEW"; exit 1; }
[ -z "$(git -C .. status --porcelain -- . ':!deploy/.env')" ] || { echo "В папке программы есть незакоммиченные изменения — остановлено"; exit 1; }

echo "1/6 Копия перед обновлением (в отдельное хранилище)"
docker compose exec -T backup backup.sh now
OLD_REF=$(git -C .. rev-parse HEAD)
# Сбой сборки или миграции (шаги 2–3): работающая версия $OLD не останавливалась; файлы программы
# возвращаются к ней, чтобы папка соответствовала работающей версии (найдено на стенде 14.11.2026: после сбоя
# миграции папка оставалась на новой версии, и rollback.sh выдавал неверное сообщение).
# Миграции выполняются в одной транзакции — при ошибке база остаётся прежней (проверено там же).
abort() {
  git -C .. checkout --quiet "$OLD_REF" || true
  echo "ОБНОВЛЕНИЕ ПРЕРВАНО на шаге $STEP. Работает прежняя версия $OLD, файлы программы возвращены к ней."
  echo "База не изменена (миграции — одна транзакция). Журнал: выше. Проверка: bash scripts/status.sh"
}
STEP=2; trap abort ERR
echo "2/6 Переход на $NEW и образы (работающая версия $OLD не останавливается)"
git -C .. checkout --quiet "$NEW"
if [ -n "$IMAGES" ]; then
  bash scripts/images.sh load "$IMAGES"
  bash scripts/images.sh check "$NEW"
elif [ -f scripts/images.sh ] && bash scripts/images.sh check "$NEW" >/dev/null 2>&1; then
  echo "   образы $NEW уже есть — сборка не нужна"
else
  echo "   сборка из закреплённой основы (пакеты Alpine могут быть новее проверенных; рекомендуется --images)"
  APP_VERSION="$NEW" docker compose build app web backup
fi
STEP=3
echo "3/6 Миграции базы"
APP_VERSION="$NEW" docker compose run --rm migrate
trap - ERR
echo "4/6 Перезапуск на $NEW"
echo "$OLD" > .previous-version
sed -i "s/^APP_VERSION=.*/APP_VERSION=$NEW/" .env
docker compose up -d app web backup
echo "5/6 Проверка работы"
for i in $(seq 1 30); do
  if docker compose exec -T app wget -qO- http://127.0.0.1:3000/api/health | grep -q '"ok":true'; then
    echo "6/6 Готово: работает $NEW (прежняя версия $OLD сохранена в .previous-version)"; exit 0
  fi
  sleep 5
done
echo "ВНИМАНИЕ: $NEW не отвечает. Журнал: docker compose logs --tail=200 app. Откат: bash scripts/rollback.sh"
exit 1
