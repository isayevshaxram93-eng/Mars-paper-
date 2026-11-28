#!/usr/bin/env bash
# Первый запуск на новом сервере (docs/28, «Первый запуск»). Пустая база, без демонстрационных данных.
#   bash scripts/first-run.sh --login owner --name "Фамилия Имя Владельца"
# Временный пароль владельца показывается один раз в этом терминале; при первом входе программа требует сменить его.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "Нет deploy/.env — сначала bash scripts/gen-env.sh"; exit 1; }
grep -q "__generate__" .env && { echo "В deploy/.env остались незаполненные пароли"; exit 1; }
LOGIN=""; NAME=""
while [ $# -gt 0 ]; do case "$1" in --login) LOGIN="$2"; shift 2;; --name) NAME="$2"; shift 2;; *) shift;; esac; done
[ -n "$LOGIN" ] && [ -n "$NAME" ] || { echo 'Укажите --login и --name'; exit 1; }

if docker volume inspect mars-paper_pgdata >/dev/null 2>&1; then
  echo "Том базы mars-paper_pgdata уже существует — это не первый запуск. Остановлено, данные не тронуты."; exit 1
fi
# Версия = тег Git, из которого запускаемся. Иначе rollback.sh после первого обновления не найдёт прежнюю
# версию («local» — не тег) и откат будет невозможен (найдено на стенде 14.11.2026).
TAG=$(git -C .. describe --tags --exact-match 2>/dev/null || true)
if [ -n "$TAG" ]; then
  sed -i "s/^APP_VERSION=.*/APP_VERSION=$TAG/" .env
  echo "Версия программы: $TAG"
else
  echo "ВНИМАНИЕ: папка программы не на теге Git (APP_VERSION=$(grep '^APP_VERSION=' .env | cut -d= -f2))."
  echo "Запуск возможен, но откат после первого обновления будет недоступен. Рекомендуется: git checkout <тег>."
fi
export APP_VERSION=$(grep '^APP_VERSION=' .env | cut -d= -f2)
docker compose build
docker compose up -d db
docker compose run --rm migrate
docker compose up -d app web backup
docker compose run --rm --no-deps app node apps/server/dist/cli/accounts.js create-owner --login "$LOGIN" --name "$NAME"
docker compose exec backup backup.sh now
echo "Готово. Проверка: bash scripts/status.sh"
