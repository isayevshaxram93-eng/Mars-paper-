#!/usr/bin/env bash
# VPN для работы из дома и с мобильного интернета (docs/30): WireGuard на офисном сервере (Ubuntu 24.04).
# Сотрудник через VPN видит ТОЛЬКО сервер программы (не всю офисную сеть). База данных наружу не открывается.
# Нужен входящий UDP-порт 51820 с публичного адреса офиса на сервер — при CGNAT провайдера не работает (docs/30, п. 6).
#   sudo bash install.sh --endpoint <публичный IP или имя> --lan-ip <адрес сервера в офисе> [--allow-net <сети офиса через запятую>]
set -euo pipefail
ENDPOINT=""; LAN_IP=""; PORT=51820; NET=10.66.0; KEEP_IPV6=0; ALLOW_NETS=""
while [ $# -gt 0 ]; do case "$1" in --endpoint) ENDPOINT="$2"; shift 2;; --lan-ip) LAN_IP="$2"; shift 2;; --port) PORT="$2"; shift 2;; --keep-ipv6) KEEP_IPV6=1; shift;; --allow-net) ALLOW_NETS="$2"; shift 2;; *) shift;; esac; done
[ -n "$ENDPOINT" ] && [ -n "$LAN_IP" ] || { echo "Укажите --endpoint и --lan-ip"; exit 1; }
[ "$(id -u)" = 0 ] || { echo "Нужны права root (sudo)"; exit 1; }
[ -e /etc/wireguard/wg0.conf ] && { echo "/etc/wireguard/wg0.conf уже есть — не перезаписываю"; exit 1; }
apt-get update -qq && apt-get install -y -qq wireguard qrencode >/dev/null
umask 077
mkdir -p /etc/wireguard/clients
wg genkey | tee /etc/wireguard/server.key | wg pubkey > /etc/wireguard/server.pub
cat > /etc/wireguard/wg0.conf <<CONF
# Mars Paper VPN (docs/30). Сотрудники добавляются и отзываются: add-peer.sh / revoke-peer.sh
[Interface]
Address = ${NET}.1/24
ListenPort = ${PORT}
PrivateKey = $(cat /etc/wireguard/server.key)
CONF
cat > /etc/wireguard/mars.env <<ENV
ENDPOINT=${ENDPOINT}
PORT=${PORT}
NET=${NET}
LAN_IP=${LAN_IP}
ENV
systemctl enable --now wg-quick@wg0
# Межсетевой экран: VPN-порт открыт всем (без ключа доступа ответа нет), SSH — только из сети офиса.
LAN_NET=$(ip -o -f inet addr show | awk -v ip="$LAN_IP" '$4 ~ "^"ip"/" {print $4}' | head -n1)
ufw allow "${PORT}/udp" comment 'WireGuard Mars Paper'
[ -n "$LAN_NET" ] && ufw allow from "$LAN_NET" to any port 22 proto tcp comment 'SSH LAN'
ufw default deny routed
ufw --force enable
# Программа (80/443) — только из сетей офиса (--allow-net, по умолчанию сеть LAN_IP) и из VPN; из VPN — только
# программа. Обычные правила ufw для 80/443 не действуют (Docker их обходит), поэтому — app-access.sh (DOCKER-USER).
# Проверено на стенде 14.11.2026 (docs/31); на офисном сервере проверить повторно (docs/30, п. 5).
bash "$(dirname "$0")/app-access.sh" --allow-net "${ALLOW_NETS:-$LAN_NET}"
# IPv6: отключается (рекомендованная установка, проверено на стенде 14.11.2026; нужна перезагрузка).
# --keep-ipv6 — НЕ ПРОВЕРЕН, в рекомендованную установку не входит (ipv6.sh).
bash "$(dirname "$0")/ipv6.sh" $([ "$KEEP_IPV6" = 1 ] && echo --keep)
# Наблюдаемая активность устройств: каждую минуту новые рукопожатия → /var/log/mars-vpn.log, хранение 12 месяцев.
install -m 750 "$(dirname "$0")/log-handshakes.sh" /usr/local/sbin/mars-vpn-log.sh
echo '* * * * * root /usr/local/sbin/mars-vpn-log.sh' > /etc/cron.d/mars-vpn
printf '/var/log/mars-vpn.log {\n  monthly\n  rotate 12\n  compress\n  missingok\n  notifempty\n}\n' > /etc/logrotate.d/mars-vpn
echo "VPN запущен на UDP ${PORT}. Сотрудник: sudo bash add-peer.sh <логин-латиницей>"
