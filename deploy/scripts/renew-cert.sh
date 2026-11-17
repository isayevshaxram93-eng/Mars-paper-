#!/usr/bin/env bash
# Перевыпуск сертификата программы (офис, docs/30, п. 10). Корневой сертификат НЕ меняется — на устройствах ничего
# переустанавливать не нужно.
#   bash scripts/renew-cert.sh
# Когда нужен: часы сервера ушли вперёд (долгое выключение без NAT/NTP, неверная батарейка часов), Caddy выпустил
# сертификат «из будущего», а после исправления часов устройства пишут, что сертификат ещё не действует. Caddy сам
# такой сертификат не заменяет — он перевыпускает только истекающие (тестовая машина 16.11.2026). Просроченный
# сертификат Caddy при запуске перевыпускает сам; тогда достаточно docker compose restart web.
# Сначала время: timedatectl → «System clock synchronized: yes». Без синхронизации сценарий останавливается
# (--force — если время сверено вручную).
set -euo pipefail
cd "$(dirname "$0")/.."
FORCE=0; [ "${1:-}" = "--force" ] && FORCE=1
L=$(sed -n 's/^LAN_IP=//p' .env | tail -n1)
[ -n "$L" ] || { echo "В deploy/.env нет LAN_IP"; exit 1; }
if [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" != yes ] && [ "$FORCE" = 0 ]; then
  echo "Время сервера не синхронизировано (сейчас $(date '+%F %T %z')). Сначала исправьте время (NTP)."
  echo "Если время сверено вручную и верно: bash scripts/renew-cert.sh --force"; exit 1
fi
show() { echo | openssl s_client -connect "$L:443" 2>/dev/null | openssl x509 -noout -startdate -enddate 2>/dev/null | tr '\n' ' '; }
echo "Сейчас: $(show)"
# Удаляются только выпущенные сертификаты адресов (certificates/local/*); центр сертификации (pki/) не трогается.
docker compose exec -T web sh -c 'rm -f /data/caddy/certificates/local/*/*.crt /data/caddy/certificates/local/*/*.key /data/caddy/certificates/local/*/*.json'
docker compose restart web >/dev/null 2>&1
for i in $(seq 1 15); do sleep 2; S=$(show); [ -n "$S" ] && break; done
echo "Новый: ${S:-не получен}"
echo | openssl s_client -connect "$L:443" 2>/dev/null | openssl x509 -noout -checkend 0 >/dev/null 2>&1 \
  && echo "Готово: сертификат действует. Проверьте вход с устройства." || { echo "Сертификат не получен — docker compose logs --tail=50 web"; exit 1; }
