#!/bin/sh
# Резервное копирование в отдельное хранилище (docs/28). Режимы:
#   backup.sh sync    — копии программы из тома backups (экран «Копии», каждые BACKUP_EVERY_HOURS ч) → restic
#   backup.sh direct  — независимая копия pg_dump прямо из базы (даже если программа остановлена) → restic
#   backup.sh forget  — срок хранения: KEEP_HOURLY/DAILY/WEEKLY/MONTHLY, лишнее удаляется из хранилища
#   backup.sh now     — direct + sync (перед обновлением и вручную)
# Секреты (пароли базы, ключи S3, пароль шифрования restic) — только в окружении, в журнал не выводятся.
set -eu
MODE="${1:-sync}"
STATE=/state
mkdir -p "$STATE"
stamp() { date +%Y-%m-%dT%H:%M:%S%z; }
log() { echo "[$(stamp)] backup $MODE: $*"; }
status() { printf '%s %s %s\n' "$(stamp)" "$1" "$2" > "$STATE/last-$MODE.txt"; }
ping() { [ -n "${PING_URL:-}" ] && curl -fsS -m 10 "$PING_URL$1" >/dev/null 2>&1 || true; }
fail() { log "ОШИБКА: $1"; status FAILED "$1"; ping /fail; exit 1; }

: "${RESTIC_REPOSITORY:?не задан RESTIC_REPOSITORY}" "${RESTIC_PASSWORD:?не задан RESTIC_PASSWORD}"

# Ограничение времени каждой операции restic (найдено на стенде 14.11.2026): если хранилище недоступно и пакеты
# молча отбрасываются, restic повторяет попытки десятки минут и вся служба копий стоит. RESTIC_TIMEOUT_S — предел
# для одной операции (по умолчанию 30 мин), для проверки доступности хранилища — 2 мин.
restic() { timeout "${RESTIC_TIMEOUT_S:-1800}" /usr/bin/restic "$@"; }

# Записи в хранилище — по одной (Д16, проверено на тестовом хранилище 17.11.2026): номер записи seq-N — «наибольший
# в хранилище + 1»; две записи одновременно (расписание и «backup.sh now» из update.sh, change-network.sh,
# finish-install.sh) получали один номер. Блокировка — файл в томе /state: она общая для службы, docker compose exec
# и docker compose run на этом сервере и снимается сама, если процесс завершился или контейнер перезапущен.
# Два сервера с одним хранилищем блокировка не разделяет — повтор номера ловит snapshots.sh (выбор останавливается).
exec 9>"$STATE/backup.lock"
LOCK_WAIT_S=${LOCK_WAIT_S:-$(( ${RESTIC_TIMEOUT_S:-1800} * 2 + 300 ))}
w=0
until flock -n 9; do
  [ "$w" -ge "$LOCK_WAIT_S" ] && fail "другая запись копии не завершилась за $LOCK_WAIT_S с"
  [ "$w" = 0 ] && log "ожидание: выполняется другая запись копии"
  sleep 5; w=$(( w + 5 ))
done

# Хранилище создаётся при первом запуске (зашифровано паролем RESTIC_PASSWORD — без него копии не прочитать).
rc=0; out=$(timeout 120 /usr/bin/restic cat config 2>&1 >/dev/null) || rc=$?
if [ "$rc" != 0 ]; then
  # Создаём новое хранилище, только если restic ответил «хранилища нет». Недоступность — это ошибка.
  # Только «repository does not exist»: при сетевой ошибке restic тоже пишет «unable to open config file»
  # (стенд 14.11.2026) — тогда создавать хранилище нельзя.
  echo "$out" | grep -q -i 'repository does not exist' \
    || fail "хранилище недоступно (код $rc$( [ "$rc" = 143 ] || [ "$rc" = 124 ] && echo ', нет ответа за 120 с'))"
  log "хранилище не найдено — создаю"
  restic init >/dev/null || fail "не удалось создать хранилище restic"
fi

# Отметки нового снимка (docs/31, Д16): источник, номер записи seq-N (по нему выбирается «последняя» копия, даже если
# часы сервера сбивались) и clock-suspect — если часы сервера расходятся с хранилищем (копия всё равно делается).
tags() {
  seq=$(snapshots.sh nextseq) || fail "номер записи не получен (хранилище не ответило)"
  crc=0; snapshots.sh clock --no-repo >/dev/null 2>&1 || crc=$?
  if [ "$crc" = 1 ]; then
    log "ВНИМАНИЕ: $(cut -d" " -f3- "$STATE/clock.txt" 2>/dev/null) — копия делается с отметкой clock-suspect" >&2
    echo "--tag $1 --tag seq-$seq --tag clock-suspect"
  else
    echo "--tag $1 --tag seq-$seq"
  fi
}

direct() {
  dir=/tmp/direct
  rm -rf "$dir" && mkdir -p "$dir"
  file="$dir/${DB_NAME}_direct_$(date +%Y-%m-%d_%H-%M-%S).dump"
  pg_dump -Fc -Z 6 --no-owner --no-privileges -d "$DB_NAME" -f "$file" || fail "pg_dump"
  pg_restore --list "$file" | grep -q 'TABLE DATA' || fail "копия не содержит таблиц"
  # Только имя файла, без пути: verify.sh проверяет сумму в другой папке (найдено на стенде 14.11.2026).
  (cd "$dir" && sha256sum "$(basename "$file")" > "$(basename "$file").sha256")
  T=$(tags direct) || exit 1
  # shellcheck disable=SC2086
  restic backup --quiet $T --host mars-paper "$dir" || fail "restic backup direct"
  rm -rf "$dir"
  log "готово: $(basename "$file")"
}

sync() {
  if ! ls /data/backups/*.dump >/dev/null 2>&1; then
    log "в томе backups пока нет копий программы — пропуск"
    return 0
  fi
  # EXTRA_BACKUP_PATHS — например, сертификаты офисного центра Caddy (docs/30), чтобы не переустанавливать их на устройства.
  # shellcheck disable=SC2086
  T=$(tags app) || exit 1
  # shellcheck disable=SC2086
  restic backup --quiet --skip-if-unchanged $T --host mars-paper /data/backups ${EXTRA_BACKUP_PATHS:-} || fail "restic backup app"
  log "готово: $(ls /data/backups/*.dump | wc -l) копий программы в хранилище"
}

forget() {
  # Офис (docs/30): хранилище на NAS в режиме «только добавление» — удалять старые копии может только сам NAS.
  if [ "${FORGET_FROM_SERVER:-true}" = "false" ]; then
    restic check --quiet || fail "restic check: хранилище повреждено"
    log "хранилище проверено; срок хранения применяет NAS"
    return 0
  fi
  # Группы — по источнику (direct, app), а не по всем тегам: у каждого снимка свой номер записи seq-N (Д16).
  for src in direct app; do
    restic forget --quiet --host mars-paper --tag "$src" --group-by host \
      --keep-hourly "${KEEP_HOURLY:-48}" --keep-daily "${KEEP_DAILY:-35}" \
      --keep-weekly "${KEEP_WEEKLY:-16}" --keep-monthly "${KEEP_MONTHLY:-24}" \
      || fail "restic forget ($src)"
  done
  restic prune --quiet || fail "restic prune"
  restic check --quiet || fail "restic check: хранилище повреждено"
  log "срок хранения применён, хранилище проверено"
}

case "$MODE" in
  sync) sync ;;
  direct) direct ;;
  forget) forget ;;
  now) MODE=direct; direct; MODE=sync; sync; MODE=now ;;
  *) echo "режимы: sync | direct | forget | now"; exit 2 ;;
esac
status OK "$MODE"
ping ""
