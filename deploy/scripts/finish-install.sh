#!/usr/bin/env bash
# Завершение установки (docs/30): установка считается завершённой ТОЛЬКО после этих проверок.
#   bash scripts/finish-install.sh
# Вызывается из first-run.sh; после режима подготовки (--prepare-without-backups) — вручную, когда готов NAS;
# после обновления с v0.1.0-rc1 — один раз вручную (у rc1 нет отметки об установке).
# Проверки: программа отвечает; для офиса — выполнен шаг доступа; версия — тег Git; хранилище копий отвечает;
# служба копий запущена, копия в хранилище и проверка восстановления прошли; для офиса — NAS не даёт серверу
# удалять копии (check-append-only.sh). Любая ошибка — остановка, отметка об установке не меняется.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "Нет deploy/.env"; exit 1; }
STATE=$(sed -n 's/^INSTALL_STATE=//p' .install-state 2>/dev/null | tail -n1)
fail() {
  echo "УСТАНОВКА НЕ ЗАВЕРШЕНА: $1"
  echo "Отметка об установке не изменена (${STATE:-нет}). Исправьте и запустите снова: bash scripts/finish-install.sh"
  exit 1; }
OFFICE=0; grep -q '^COMPOSE_FILE=.*docker-compose.office.yml' .env && OFFICE=1
V=$(grep '^APP_VERSION=' .env | cut -d= -f2)
export APP_VERSION="$V"

echo "1/6 База и программа"
docker volume inspect mars-paper_pgdata >/dev/null 2>&1 || fail "базы нет — сначала bash scripts/first-run.sh"
docker compose exec -T app wget -qO- http://127.0.0.1:3000/api/health 2>/dev/null | grep -q '"ok":true' \
  || fail "программа не отвечает (docker compose ps; docker compose logs --tail=100 app)"
echo "2/6 Доступ к программе"
if [ "$OFFICE" = 1 ]; then
  [ -f /etc/mars-paper/access.env ] && [ "$(systemctl is-active mars-docker-user 2>/dev/null)" = active ] \
    || fail "не выполнен шаг доступа: sudo bash office/access/app-access.sh --allow-net <сети офиса> (docs/30, п. 4)"
  echo "    сети: $(sed -n 's/^ALLOW_NETS=//p' /etc/mars-paper/access.env)"
else echo "    облачный вариант — ограничение доступа по docs/28"; fi
echo "3/6 Версия"
TAG=$(git -C .. describe --tags --exact-match 2>/dev/null || true)
[ -n "$TAG" ] && [ "$TAG" = "$V" ] || fail "APP_VERSION=$V, а папка программы на теге «${TAG:-нет тега}» — нужна версия-тег (откат требует тег)"
[ -z "$(git -C .. status --porcelain -- . ':!deploy/.env')" ] || fail "в папке программы есть изменённые файлы (git status) — установка не из чистого тега"
echo "    $V"
echo "4/6 Хранилище копий и часы"
bash scripts/check-backup-store.sh || fail "хранилище копий не готово (см. выше)"
# Часы (docs/31, Д16): копии и сертификаты датируются часами сервера. Сверка с часами хранилища (заголовок Date).
[ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ] \
  || echo "    ВНИМАНИЕ: время сервера не синхронизировано (timedatectl) — настройте NTP (docs/30, п. 10)"
CK=0; CLK=$(docker compose run --rm --no-deps -T backup snapshots.sh clock --no-repo 2>/dev/null | tail -n1) || CK=$?
case "$CK" in
  0) echo "    часы: ${CLK#* OK }";;
  1) fail "часы сервера и хранилища расходятся: ${CLK#* ПРОБЛЕМА } — проверьте время сервера и NAS (timedatectl)";;
  *) echo "    ВНИМАНИЕ: часы хранилища не получены — сверка часов не выполнена";;
esac
echo "5/6 Служба копий: копия в хранилище и проверка восстановления"
if docker compose ps --status running --services 2>/dev/null | grep -qx backup; then
  docker compose exec -T backup backup.sh now || fail "копия в хранилище не прошла"
else
  # Первая копия — до запуска службы: служба при запуске сразу делает свою копию, и два одновременных создания
  # хранилища конфликтуют (NAS «только добавление» отвечает 403 на второе; тестовая машина 16.11.2026).
  docker compose run --rm --no-deps -T backup backup.sh now || fail "копия в хранилище не прошла"
  docker compose up -d backup >/dev/null 2>&1 || fail "служба копий не запускается"
fi
docker compose exec -T backup verify.sh || fail "проверка восстановления не прошла"
echo "6/6 Защита копий"
if [ "$OFFICE" = 1 ]; then
  bash office/nas/check-append-only.sh || fail "NAS позволяет серверу удалять копии — нужен режим «только добавление» (docs/30, п. 3)"
else echo "    облачный вариант — защита хранилища по docs/28"; fi

PREP=$(sed -n 's/^PREPARED_AT=//p' .install-state 2>/dev/null | tail -n1)
{ echo "INSTALL_STATE=complete"
  echo "COMPLETED_AT=$(date '+%Y-%m-%d %H:%M %z')"
  echo "VERSION=$V"
  [ -z "$PREP" ] || echo "PREPARED_AT=$PREP"
} > .install-state.tmp && mv .install-state.tmp .install-state
echo "================================================================================"
echo " УСТАНОВКА ЗАВЕРШЕНА: $V. Копии и проверка восстановления работают. Проверка: bash scripts/status.sh"
echo "================================================================================"
