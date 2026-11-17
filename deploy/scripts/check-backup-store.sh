#!/usr/bin/env bash
# Предварительная проверка хранилища копий (docs/30, п. 3) — до создания базы и при завершении установки.
#   bash scripts/check-backup-store.sh [--timeout 60]
# Запускает preflight.sh из образа службы копий отдельным временным контейнером: ничего не создаёт (ни базы,
# ни томов, ни хранилища) и не меняет. Время ограничено (по умолчанию 60 с), недоступный NAS не задерживает дольше.
# Пароли берутся из deploy/.env (или файла MARS_ENV_FILE — так change-network.sh проверяет новые настройки до записи)
# и на экран не выводятся.
set -euo pipefail
cd "$(dirname "$0")/.."
T=60; [ "${1:-}" = "--timeout" ] && T="${2:?}"
[[ "$T" =~ ^[0-9]+$ ]] || { echo "Неверный --timeout"; exit 1; }
ENVF="${MARS_ENV_FILE:-.env}"
[ -f "$ENVF" ] || { echo "Нет $ENVF"; exit 1; }
v() { sed -n "s/^$1=//p" "$ENVF" | tail -n1 | sed -E "s/^\"(.*)\"\$/\\1/; s/^'(.*)'\$/\\1/"; }
IMG="mars-paper-backup:$(v APP_VERSION)"
docker image inspect "$IMG" >/dev/null 2>&1 || { echo "Нет образа $IMG — сначала сборка или загрузка образов"; exit 1; }
RESTIC_REPOSITORY=$(v RESTIC_REPOSITORY); RESTIC_PASSWORD=$(v RESTIC_PASSWORD)
[ -n "$RESTIC_REPOSITORY" ] && [ -n "$RESTIC_PASSWORD" ] || { echo "ОСТАНОВЛЕНО: в $ENVF не задан RESTIC_REPOSITORY или RESTIC_PASSWORD"; exit 1; }
case "$RESTIC_REPOSITORY" in *CHANGE_ME*) echo "ОСТАНОВЛЕНО: в RESTIC_REPOSITORY остался образец CHANGE_ME — укажите пароль записи NAS"; exit 1;; esac
if grep -q '^COMPOSE_FILE=.*docker-compose.office.yml' "$ENVF"; then AWS_ACCESS_KEY_ID=""; AWS_SECRET_ACCESS_KEY=""
else AWS_ACCESS_KEY_ID=$(v S3_ACCESS_KEY_ID); AWS_SECRET_ACCESS_KEY=$(v S3_SECRET_ACCESS_KEY); fi
AWS_DEFAULT_REGION=$(v S3_REGION); AWS_DEFAULT_REGION=${AWS_DEFAULT_REGION:-us-east-1}
export RESTIC_REPOSITORY RESTIC_PASSWORD AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION
echo "Проверка хранилища копий (не дольше $T с)…"
rc=0
timeout -k 10 $((T + 30)) docker run --rm --entrypoint /usr/local/bin/preflight.sh \
  -e RESTIC_REPOSITORY -e RESTIC_PASSWORD -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION \
  -e PREFLIGHT_TIMEOUT_S="$T" "$IMG" || rc=$?
[ "$rc" != 124 ] || echo "ОСТАНОВЛЕНО: проверка хранилища не завершилась за $((T + 30)) с"
exit "$rc"
