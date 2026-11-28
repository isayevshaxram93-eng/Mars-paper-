#!/usr/bin/env bash
# Отзыв VPN-доступа (увольнение, потеря телефона): sudo bash revoke-peer.sh ivanov-phone
# Действует сразу. Учётную запись в программе блокирует владелец или ГМ отдельно («Сотрудники → Заблокировать»).
set -euo pipefail
NAME="${1:?Укажите имя доступа}"
[ "$(id -u)" = 0 ] || { echo "Нужны права root (sudo)"; exit 1; }
CONF=/etc/wireguard/wg0.conf
grep -q "^# peer: ${NAME}\$" "$CONF" || { echo "Доступа ${NAME} нет"; exit 1; }
cp "$CONF" "$CONF.bak.$(date +%Y%m%d%H%M%S)"
# Удаляется блок от строки «# peer: имя» до следующего «# peer:» или конца файла.
awk -v n="# peer: ${NAME}" '$0 == n {skip = 1; next} /^# peer: / {skip = 0} !skip' "$CONF" > "$CONF.new"
# Пустая строка перед удалённым блоком не мешает; файл заменяется целиком.
mv "$CONF.new" "$CONF" && chmod 600 "$CONF"
wg syncconf wg0 <(wg-quick strip wg0)
rm -f "/etc/wireguard/clients/${NAME}.conf"
echo "Доступ ${NAME} отозван."
