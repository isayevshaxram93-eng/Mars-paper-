#!/usr/bin/env bash
# Список VPN-доступов и время последнего подключения: sudo bash list-peers.sh
set -euo pipefail
CONF=/etc/wireguard/wg0.conf
awk '/^# peer: /{name=$3} /^PublicKey = /{if (name) {print name, $3; name=""}}' "$CONF" | while read -r name key; do
  hs=$(wg show wg0 latest-handshakes | awk -v k="$key" '$1 == k {print $2}')
  if [ -n "$hs" ] && [ "$hs" != 0 ]; then when=$(date -d "@$hs" '+%Y-%m-%d %H:%M'); else when="не подключался"; fi
  printf '%-24s %s\n' "$name" "$when"
done
