#!/usr/bin/env bash
# Личный VPN-доступ сотрудника (одно устройство — один доступ): sudo bash add-peer.sh ivanov-phone
# Печатает QR-код для приложения WireGuard на телефоне и сохраняет файл для компьютера
# (/etc/wireguard/clients/<имя>.conf — передать сотруднику лично, не через мессенджеры).
# Доступ только к серверу программы. Отзыв: revoke-peer.sh <имя>.
set -euo pipefail
NAME="${1:?Укажите имя доступа латиницей, например ivanov-phone}"
[[ "$NAME" =~ ^[a-z0-9-]{3,32}$ ]] || { echo "Имя: латиница, цифры, дефис, 3–32 символа"; exit 1; }
[ "$(id -u)" = 0 ] || { echo "Нужны права root (sudo)"; exit 1; }
. /etc/wireguard/mars.env
grep -q "^# peer: ${NAME}\$" /etc/wireguard/wg0.conf && { echo "Доступ ${NAME} уже есть"; exit 1; }
USED=$(grep -oE "${NET//./\\.}\.[0-9]+/32" /etc/wireguard/wg0.conf | cut -d. -f4 | cut -d/ -f1 || true)
N=2; while echo "$USED" | grep -qx "$N"; do N=$((N + 1)); done
[ "$N" -le 254 ] || { echo "Нет свободных адресов"; exit 1; }
umask 077
KEY=$(wg genkey); PUB=$(echo "$KEY" | wg pubkey); PSK=$(wg genpsk)
cat >> /etc/wireguard/wg0.conf <<PEER

# peer: ${NAME}
[Peer]
PublicKey = ${PUB}
PresharedKey = ${PSK}
AllowedIPs = ${NET}.${N}/32
PEER
cat > "/etc/wireguard/clients/${NAME}.conf" <<CLIENT
[Interface]
PrivateKey = ${KEY}
Address = ${NET}.${N}/32

[Peer]
PublicKey = $(cat /etc/wireguard/server.pub)
PresharedKey = ${PSK}
Endpoint = ${ENDPOINT}:${PORT}
# Через VPN идёт только связь с сервером программы, остальной интернет — напрямую.
AllowedIPs = ${NET}.1/32, ${LAN_IP}/32
PersistentKeepalive = 25
CLIENT
wg syncconf wg0 <(wg-quick strip wg0)
echo "Доступ ${NAME}: адрес ${NET}.${N}. QR-код для телефона (показать сотруднику на экране, не фотографировать в чаты):"
qrencode -t ansiutf8 < "/etc/wireguard/clients/${NAME}.conf"
echo "Файл для компьютера: /etc/wireguard/clients/${NAME}.conf"
