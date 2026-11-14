#!/usr/bin/env bash
# Наблюдаемая активность VPN-устройств (docs/30, п. 5) — НЕ журнал входов и выходов пользователей. Сам WireGuard хранит только время ПОСЛЕДНЕГО «рукопожатия» каждого
# устройства и при перезапуске забывает его. Этот сценарий запускается каждую минуту (cron из install.sh) и
# дописывает в /var/log/mars-vpn.log строку при каждом новом рукопожатии:
#   время  имя-доступа  внешний-адрес:порт  принято/отправлено байт
# Пока устройство подключено, рукопожатие повторяется примерно каждые 2 минуты, поэтому начало и конец
# сеанса видны лишь приблизительно (у простаивающего устройства рукопожатий может не быть). Кто и что делал
# в программе — только в журнале самой программы.
# Ротация журнала: /etc/logrotate.d/mars-vpn (хранится 12 месяцев).
set -euo pipefail
CONF=/etc/wireguard/wg0.conf
STATE=/var/lib/mars-vpn
LOG=/var/log/mars-vpn.log
mkdir -p "$STATE"
declare -A NAME
while read -r n k; do NAME[$k]=$n; done < <(awk '/^# peer: /{name=$3} /^PublicKey = /{if (name) {print name, $3; name=""}}' "$CONF")
wg show wg0 dump | tail -n +2 | while IFS=$'\t' read -r key _psk endpoint _ips hs rx tx _ka; do
  [ "$hs" = 0 ] && continue
  f="$STATE/$(echo "$key" | tr '/+' '_-')"
  [ "$(cat "$f" 2>/dev/null)" = "$hs" ] && continue
  echo "$hs" > "$f"
  printf '%s %-24s %s rx=%s tx=%s\n' "$(date -d "@$hs" '+%Y-%m-%d %H:%M:%S')" "${NAME[$key]:-неизвестный}" "$endpoint" "$rx" "$tx" >> "$LOG"
done
