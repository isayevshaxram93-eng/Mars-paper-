#!/usr/bin/env bash
# Первый запуск на новом сервере (docs/28, docs/30). Пустая рабочая база, без демонстрационных данных.
#   bash scripts/first-run.sh --login owner --name "Фамилия Имя Владельца" [--images <архив образов>]
#   bash scripts/first-run.sh ... --prepare-without-backups     — ТОЛЬКО явно, для подготовки без NAS (этап А)
# Временный пароль владельца показывается один раз в этом терминале; при первом входе программа требует сменить его.
#
# Порядок (docs/30): gen-env.sh → для офиса шаг доступа office/access/app-access.sh → first-run.sh.
# До создания базы проверяется хранилище копий (scripts/check-backup-store.sh, не дольше 60 с). Если оно не отвечает
# или пароль неверен — остановка, база не создаётся. Установка считается завершённой только после
# scripts/finish-install.sh (его вызывает этот сценарий): копия, проверка восстановления и, для офиса, «только
# добавление» на NAS. Состояние — в deploy/.install-state, видно первой строкой bash scripts/status.sh.
#
# --prepare-without-backups: база и владелец создаются, служба копий НЕ запускается, установка остаётся
#   «НЕ ЗАВЕРШЕНА». Рабочие данные в этом режиме не вносить. Когда NAS готов: bash scripts/finish-install.sh.
# --images <архив>: проверенные образы из комплекта (scripts/images.sh) — сборка на сервере не нужна.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "Нет deploy/.env — сначала bash scripts/gen-env.sh"; exit 1; }
grep -q "__generate__" .env && { echo "В deploy/.env остались незаполненные пароли"; exit 1; }
LOGIN=""; NAME=""; PREPARE=0; IMAGES=""
while [ $# -gt 0 ]; do case "$1" in
  --login) LOGIN="${2:?}"; shift 2;;
  --name) NAME="${2:?}"; shift 2;;
  --prepare-without-backups) PREPARE=1; shift;;
  --images) IMAGES="${2:?}"; shift 2;;
  *) echo "Неизвестный параметр: $1"; exit 1;;
esac; done
[ -n "$LOGIN" ] && [ -n "$NAME" ] || { echo 'Укажите --login и --name'; exit 1; }

if docker volume inspect mars-paper_pgdata >/dev/null 2>&1; then
  echo "Том базы mars-paper_pgdata уже существует — это не первый запуск. Остановлено, данные не тронуты."; exit 1
fi
# Офис: программа ни минуты не работает без ограничения доступа (docs/30, п. 4).
if grep -q '^COMPOSE_FILE=.*docker-compose.office.yml' .env; then
  if [ ! -f /etc/mars-paper/access.env ] || [ "$(systemctl is-active mars-docker-user 2>/dev/null)" != active ]; then
    echo "Сначала обязательный шаг доступа к программе:"
    echo "  sudo bash office/access/app-access.sh --allow-net <сети офиса>   (docs/30, п. 4)"
    echo "Остановлено, ничего не создано."; exit 1
  fi
fi
# Версия = тег Git, из которого запускаемся. Иначе rollback.sh после первого обновления не найдёт прежнюю
# версию («local» — не тег) и откат будет невозможен (найдено на стенде 14.11.2026).
TAG=$(git -C .. describe --tags --exact-match 2>/dev/null || true)
if [ -n "$TAG" ]; then
  sed -i "s/^APP_VERSION=.*/APP_VERSION=$TAG/" .env
  echo "Версия программы: $TAG"
else
  echo "ВНИМАНИЕ: папка программы не на теге Git (APP_VERSION=$(grep '^APP_VERSION=' .env | cut -d= -f2))."
  echo "Запуск возможен, но установка не будет отмечена завершённой (finish-install.sh требует тег). Рекомендуется: git checkout <тег>."
fi
export APP_VERSION=$(grep '^APP_VERSION=' .env | cut -d= -f2)

if [ -n "$IMAGES" ]; then
  echo "Образы из комплекта: $IMAGES"
  bash scripts/images.sh load "$IMAGES"
  bash scripts/images.sh check "$APP_VERSION" || { echo "В архиве нет образов версии $APP_VERSION — остановлено"; exit 1; }
elif bash scripts/images.sh check "$APP_VERSION" >/dev/null 2>&1; then
  echo "Образы версии $APP_VERSION уже есть на сервере — сборка не нужна."
else
  echo "Сборка образов из закреплённой основы. ВНИМАНИЕ: пакеты Alpine могут быть новее проверенных;"
  echo "для рабочей установки рекомендуются проверенные образы из комплекта (--images)."
  docker compose build
fi

if [ "$PREPARE" = 0 ]; then
  bash scripts/check-backup-store.sh || {
    echo "Первый запуск остановлен ДО создания базы: база, владелец и тома не созданы. Исправьте хранилище копий"
    echo "(RESTIC_REPOSITORY и пароль записи в deploy/.env, NAS, docs/30 п. 3) и запустите снова."
    echo "Подготовка без NAS — только явно: --prepare-without-backups (установка останется незавершённой)."
    exit 1; }
fi

docker compose up -d db
docker compose run --rm migrate
docker compose up -d app web
docker compose run --rm --no-deps app node apps/server/dist/cli/accounts.js create-owner --login "$LOGIN" --name "$NAME"

if [ "$PREPARE" = 1 ]; then
  printf 'INSTALL_STATE=prepare\nPREPARED_AT=%s\nVERSION=%s\n' "$(date '+%Y-%m-%d %H:%M %z')" "$APP_VERSION" > .install-state.tmp
  mv .install-state.tmp .install-state
  echo "================================================================================"
  echo " РЕЖИМ ПОДГОТОВКИ: УСТАНОВКА НЕ ЗАВЕРШЕНА — копии не настроены, служба копий не запущена."
  echo " Рабочие данные не вносить. Когда NAS готов: bash scripts/finish-install.sh"
  echo "================================================================================"
  exit 0
fi
printf 'INSTALL_STATE=incomplete\nVERSION=%s\n' "$APP_VERSION" > .install-state.tmp && mv .install-state.tmp .install-state
bash scripts/finish-install.sh   # первая копия, запуск службы копий, проверка восстановления
