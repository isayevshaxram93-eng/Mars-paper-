#!/bin/sh
# Срок хранения копий — выполняется ТОЛЬКО на NAS (docs/30, п. 3), например еженедельно в воскресенье 05:00
# (Synology: Панель управления → Планировщик задач → Пользовательский сценарий, пользователь root).
#   sh nas-retention.sh
# Работает прямо с папкой хранилища, мимо rest-server, поэтому режим «только добавление» ей не мешает.
# Нужен пароль шифрования копий (тот же RESTIC_PASSWORD): файл /volume1/mars-restic-admin/restic.pass,
# права 600, папка недоступна по сети. Пароль на экран не выводится.
# restic на NAS запускается из официального образа, чтобы не ставить его в систему NAS.
set -eu
REPO_DIR=/volume1/mars-restic/mars-backup
PASS_FILE=/volume1/mars-restic-admin/restic.pass
LOG=/volume1/mars-restic-admin/retention.log
R="docker run --rm -v $REPO_DIR:/repo -v $PASS_FILE:/pass:ro restic/restic:0.18.0 -r /repo --password-file /pass"
{
  echo "== $(date '+%Y-%m-%d %H:%M') срок хранения"
  # Почасовые — 2 суток, ежедневные — 35 дней, еженедельные — 16 недель, ежемесячные — 24 месяца.
  # Снимки проверки режима «только добавление» (тег append-only-test) не храним.
  # Удаляются по идентификаторам: правило --keep-tag restic не применяет к последнему снимку группы
  # («refusing to delete last snapshot») — найдено на стенде 14.11.2026.
  ids=$($R snapshots --tag append-only-test --json | grep -o '"short_id":"[0-9a-f]*"' | cut -d'"' -f4 | tr '\n' ' ')
  [ -n "$ids" ] && $R forget $ids
  echo "пробных снимков удалено: $(echo $ids | wc -w)"
  $R forget --host mars-paper --group-by host,tags \
    --keep-hourly 48 --keep-daily 35 --keep-weekly 16 --keep-monthly 24 --prune
  $R check
  echo "готово"
} >> "$LOG" 2>&1 || { echo "ОШИБКА — см. $LOG"; exit 1; }
