#!/bin/sh
# Расписание службы копий (docs/28, docs/30). Время — TZ (по умолчанию Asia/Tashkent).
#   каждые SYNC_EVERY_MINUTES мин  — копии программы → хранилище (sync)
#   каждые DIRECT_DUMP_EVERY_HOURS ч — независимая копия базы → хранилище (direct)
#   ежедневно в 03:xx                — срок хранения и проверка хранилища (forget)
#   раз в неделю (VERIFY_WEEKDAY, 0 = воскресенье) в 04:xx — проверка восстановления (verify)
#   каждые 15 мин                    — сторож: не устарели ли копии (watch, см. ниже)
# Ошибка одного шага не останавливает расписание: она пишется в журнал и в /state, при PING_URL — оповещение.
set -u
STATE=/state
mkdir -p "$STATE"
last() { cat "$STATE/at-$1" 2>/dev/null || echo 0; }
mark() { date +%s > "$STATE/at-$1"; }
SYNC_S=$(( ${SYNC_EVERY_MINUTES:-60} * 60 ))
DIRECT_S=$(( ${DIRECT_DUMP_EVERY_HOURS:-6} * 3600 ))
APP_S=$(( ${APP_BACKUP_EVERY_HOURS:-3} * 3600 ))
GRACE=${WATCH_GRACE_S:-1800}          # запас к каждому порогу
DELAY=${WATCH_START_DELAY_S:-3600}    # первая проверка — через час после запуска службы
EVERY=${WATCH_EVERY_S:-900}           # затем каждые 15 мин
STUCK_S=$(( ${RESTIC_TIMEOUT_S:-1800} + GRACE ))  # основной цикл не отмечался дольше — служба копий зависла

# Сторож. Ловит не только ошибки шагов, но и «тихие» сбои: программа перестала делать копии, служба копий
# не может достучаться до NAS, шаг ни разу не прошёл, основной цикл завис. Условия (запас GRACE, 30 мин):
#   - самая новая копия программы в томе backups старше APP_BACKUP_EVERY_HOURS + 30 мин;
#   - последняя УСПЕШНАЯ отправка в хранилище (sync) старше 2 × SYNC_EVERY_MINUTES + 30 мин;
#   - последняя успешная независимая копия (direct) старше 2 × DIRECT_DUMP_EVERY_HOURS + 30 мин.
# Тревога пишется в /state/ALERT (видна в scripts/status.sh) и, если задан PING_URL, отправляется
# не чаще раза в час. Когда всё восстановилось — /state/ALERT удаляется.
#   - основной цикл не отмечался дольше RESTIC_TIMEOUT_S + GRACE (зависание шага);
#   - часы сервера расходятся с хранилищем (NAS) больше CLOCK_TOLERANCE_S или в хранилище есть снимки «из будущего»
#     (snapshots.sh clock, Д16): «последняя» копия неоднозначна, восстанавливать по id.
# Сторож работает ОТДЕЛЬНЫМ процессом: зависший шаг копирования его не останавливает (найдено на стенде
# 14.11.2026 — при выключенном NAS restic повторял попытки, и сторож внутри того же цикла молчал).
# Если остановлен весь контейнер или сервер — это ловит только внешняя проверка (PING_URL) или просмотр status.sh.
ok_age() { # возраст последнего успешного шага, сек (очень большое число, если успешного не было)
  f="$STATE/last-$1.txt"
  if [ -f "$f" ] && grep -q ' OK ' "$f"; then echo $(( $(date +%s) - $(date -r "$f" +%s) )); else echo 999999999; fi
}
watch() {
  now=$(date +%s); msg=""
  newest=$(ls -t /data/backups/*.dump 2>/dev/null | head -n1)
  if [ -z "$newest" ]; then
    msg="$msg; в томе backups нет копий программы"
  elif [ $(( now - $(date -r "$newest" +%s) )) -gt $(( APP_S + GRACE )) ]; then
    msg="$msg; программа не делает копии: последняя $(basename "$newest")"
  fi
  [ "$(ok_age sync)" -gt $(( 2 * SYNC_S + GRACE )) ] && msg="$msg; нет успешной отправки в хранилище: $(cat "$STATE/last-sync.txt" 2>/dev/null || echo 'ни разу')"
  [ $(( now - $(last loop) )) -gt "$STUCK_S" ] && msg="$msg; служба копий не завершает шаг дольше $(( STUCK_S / 60 )) мин"
  [ "$(ok_age direct)" -gt $(( 2 * DIRECT_S + GRACE )) ] && msg="$msg; нет успешной независимой копии: $(cat "$STATE/last-direct.txt" 2>/dev/null || echo 'ни разу')"
  c=$(snapshots.sh clock 2>/dev/null) || { [ $? = 1 ] && msg="$msg; часы: ${c#* ПРОБЛЕМА }"; }
  if [ -n "$msg" ]; then
    echo "$(date +%Y-%m-%dT%H:%M:%S%z) ТРЕВОГА${msg}" > "$STATE/ALERT"
    echo "[$(date)] backup watch: ТРЕВОГА${msg}"
    if [ -n "${PING_URL:-}" ] && [ $(( now - $(last alert) )) -ge 3600 ]; then
      curl -fsS -m 10 "${PING_URL}/fail" >/dev/null 2>&1 || true
      mark alert
    fi
  elif [ -f "$STATE/ALERT" ]; then
    rm -f "$STATE/ALERT"; echo "[$(date)] backup watch: копии в норме, тревога снята"
  fi
}

echo "[$(date)] служба копий запущена: sync каждые ${SYNC_EVERY_MINUTES:-60} мин, direct каждые ${DIRECT_DUMP_EVERY_HOURS:-6} ч"
mark loop
( sleep "$DELAY"; while true; do watch; sleep "$EVERY"; done ) &
while true; do
  now=$(date +%s); mark loop
  # Часы переведены назад (отметка шага «из будущего»): шаг выполняется сразу, а не ждёт, пока часы догонят (Д16).
  for s in direct sync; do
    [ $(( now - $(last $s) )) -lt -"${CLOCK_TOLERANCE_S:-300}" ] && { echo "[$(date)] часы сервера переведены назад: прошлый шаг $s отмечен $(date -d "@$(last $s)")"; echo 0 > "$STATE/at-$s"; }
  done
  if [ $(( now - $(last direct) )) -ge "$DIRECT_S" ]; then backup.sh direct; mark direct; fi
  if [ $(( now - $(last sync) )) -ge "$SYNC_S" ]; then backup.sh sync; mark sync; fi
  today=$(date +%Y-%m-%d)
  if [ "$(date +%H)" = "03" ] && [ "$(cat "$STATE/day-forget" 2>/dev/null)" != "$today" ]; then
    backup.sh forget && echo "$today" > "$STATE/day-forget"
  fi
  if [ "$(date +%w)" = "${VERIFY_WEEKDAY:-0}" ] && [ "$(date +%H)" = "04" ] && [ "$(cat "$STATE/day-verify" 2>/dev/null)" != "$today" ]; then
    verify.sh && echo "$today" > "$STATE/day-verify"
  fi
  sleep 60
done
