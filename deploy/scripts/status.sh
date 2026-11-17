#!/usr/bin/env bash
# Состояние сервера Mars Paper (docs/29): установка, доступ, службы, ответ программы, последние копии и проверка восстановления.
set -uo pipefail
cd "$(dirname "$0")/.."
# Первая строка — завершена ли установка (scripts/finish-install.sh, docs/30). Рабочий запуск — только при «завершена».
STATE=$(sed -n 's/^INSTALL_STATE=//p' .install-state 2>/dev/null | tail -n1)
case "$STATE" in
  complete) echo "== Установка завершена ($(sed -n 's/^COMPLETED_AT=//p' .install-state | tail -n1))";;
  prepare)  echo "!!! УСТАНОВКА НЕ ЗАВЕРШЕНА — копии не настроены. Рабочие данные не вносить."
            echo "!!! Режим подготовки с $(sed -n 's/^PREPARED_AT=//p' .install-state | tail -n1). Завершение: bash scripts/finish-install.sh";;
  incomplete) echo "!!! УСТАНОВКА НЕ ЗАВЕРШЕНА — проверки finish-install.sh не прошли. Рабочие данные не вносить."
            echo "!!! Исправьте причину и запустите: bash scripts/finish-install.sh";;
  *)        echo "!!! Установка не отмечена завершённой (нет deploy/.install-state). Проверка и отметка: bash scripts/finish-install.sh";;
esac
if grep -q '^COMPOSE_FILE=.*docker-compose.office.yml' .env 2>/dev/null; then
  AC=/etc/mars-paper/access.env
  if [ -f "$AC" ] && [ "$(systemctl is-active mars-docker-user 2>/dev/null)" = active ]; then
    echo "== Доступ к программе: настроен — сети $(sed -n 's/^ALLOW_NETS=//p' "$AC"), VPN: $([ "$(sed -n 's/^VPN=//p' "$AC")" = 1 ] && echo разрешён || echo нет)"
  elif [ -f /etc/mars-paper/app-allow-nets ]; then
    echo "!!! Доступ к программе: прежний формат v0.1.0-rc1 — выполните: sudo bash office/access/app-access.sh (без параметров)"
  else
    echo "!!! Доступ к программе: НЕ НАСТРОЕН — sudo bash office/access/app-access.sh --allow-net <сети офиса> (docs/30, п. 4)"
  fi
fi
echo "== Службы"; docker compose ps --format 'table {{.Service}}\t{{.Status}}'
echo "== Программа"; docker compose exec -T app wget -qO- http://127.0.0.1:3000/api/health; echo
echo "== Версия"; grep '^APP_VERSION=' .env
L=$(sed -n 's/^LAN_IP=//p' .env | tail -n1)
if [ -n "$L" ]; then
  C=$(echo | timeout 10 openssl s_client -connect "$L:443" 2>/dev/null | openssl x509 -noout -startdate -enddate 2>/dev/null)
  NB=$(sed -n 's/^notBefore=//p' <<<"$C"); NA=$(sed -n 's/^notAfter=//p' <<<"$C")
  if [ -z "$C" ]; then echo "!!! Сертификат программы на $L не получен (docker compose logs --tail=50 web)"
  elif [ "$(date -d "$NB" +%s)" -gt "$(date +%s)" ]; then echo "!!! Сертификат программы ещё не действует (с $NB) — часы? bash scripts/renew-cert.sh"
  elif [ "$(date -d "$NA" +%s)" -lt "$(date +%s)" ]; then echo "!!! Сертификат программы просрочен ($NA) — docker compose restart web"
  else echo "== Сертификат программы на $L действует до $NA; время сервера $(date '+%F %T %z'), синхронизация: $(timedatectl show -p NTPSynchronized --value 2>/dev/null)"; fi
fi
if ! docker compose ps --status running --services 2>/dev/null | grep -qx backup; then
  echo "== Копии: служба копий НЕ ЗАПУЩЕНА$([ "$STATE" = prepare ] && echo " (режим подготовки)")"
  echo "== Диск"; df -h / | tail -n 1; exit 0
fi
echo "== Копии (последний результат каждого шага)"
docker compose exec -T backup sh -c 'for f in /state/last-*.txt; do [ -f "$f" ] && echo "$(basename "$f" .txt): $(cat "$f")"; done'
echo "== Тревога копий"
docker compose exec -T backup sh -c 'cat /state/ALERT 2>/dev/null || echo "нет"'
echo "== Часы (сверка с хранилищем, docs/31 Д16)"
docker compose exec -T backup sh -c 'snapshots.sh clock >/dev/null 2>&1; r=$(cut -d" " -f2- /state/clock.txt 2>/dev/null); case "$r" in OK*) echo "$r";; *) echo "!!! $r";; esac'
[ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ] || echo "!!! Время сервера НЕ синхронизировано (timedatectl): копии и сертификаты зависят от часов"
echo "== Снимки в хранилище (последние 5; «последняя» — с наибольшим номером записи)"
docker compose exec -T backup sh -c 'timeout 90 snapshots.sh list --last 5 || echo "хранилище не ответило"' 2>/dev/null
echo "== Диск"; df -h / | tail -n 1
