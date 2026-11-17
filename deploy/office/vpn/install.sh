#!/usr/bin/env bash
# VPN для работы из дома и с мобильного интернета (docs/30): WireGuard на офисном сервере (Ubuntu 24.04).
# Сотрудник через VPN видит ТОЛЬКО сервер программы (не всю офисную сеть). База данных наружу не открывается.
# Нужен входящий UDP-порт 51820 с публичного адреса офиса на сервер — при CGNAT провайдера не работает (docs/30, п. 6).
#   sudo bash install.sh --endpoint <публичный IP или имя> [--lan-ip <адрес сервера в офисе, по умолчанию LAN_IP из deploy/.env>]
# До установки VPN обязателен шаг доступа к программе: office/access/app-access.sh --allow-net <сети офиса>.
# После установки VPN программа из VPN ещё НЕ открыта — это отдельный шаг: office/access/app-access.sh --add-vpn.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="${MARS_ENV_FILE:-$HERE/../../.env}"
ENDPOINT=""; LAN_IP=""; PORT=51820; NET=10.66.0; KEEP_IPV6=0
while [ $# -gt 0 ]; do case "$1" in --endpoint) ENDPOINT="$2"; shift 2;; --lan-ip) LAN_IP="$2"; shift 2;; --port) PORT="$2"; shift 2;; --keep-ipv6) KEEP_IPV6=1; shift;;
  --allow-net) echo "--allow-net больше не используется: сети офиса задаёт office/access/app-access.sh"; exit 1;; *) shift;; esac; done
[ -n "$ENDPOINT" ] || { echo "Укажите --endpoint <публичный IP или имя>"; exit 1; }
[ "$(id -u)" = 0 ] || { echo "Нужны права root (sudo)"; exit 1; }
[ -e /etc/wireguard/wg0.conf ] && { echo "/etc/wireguard/wg0.conf уже есть — не перезаписываю"; exit 1; }
[ -f /etc/mars-paper/access.env ] || { echo "Сначала обязательный шаг доступа к программе: sudo bash $HERE/../access/app-access.sh --allow-net <сети офиса>"; exit 1; }
ENV_LAN_IP=$(sed -n 's/^LAN_IP=//p' "$ENV_FILE" 2>/dev/null | tail -n1)
LAN_IP="${LAN_IP:-$ENV_LAN_IP}"
[ -n "$LAN_IP" ] && [ "$LAN_IP" = "$ENV_LAN_IP" ] || { echo "LAN_IP ($LAN_IP) не совпадает с LAN_IP в $ENV_FILE ($ENV_LAN_IP)"; exit 1; }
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
# Межсетевой экран: VPN-порт открыт всем (без ключа доступа ответа нет). SSH через VPN закрыт: SSH разрешён только
# из сетей --ssh-net шага доступа. Из VPN к серверу, контейнерам и сети офиса — ничего: это ограничение уже стоит
# в цепочке MARS-SERVER (app-access.sh). Программа из VPN откроется только после отдельного app-access.sh --add-vpn.
ufw allow "${PORT}/udp" comment 'WireGuard Mars Paper'
ufw default deny routed
ufw --force enable
# IPv6: отключается (рекомендованная установка, проверено на стенде 14.11.2026; нужна перезагрузка).
# --keep-ipv6 — НЕ ПРОВЕРЕН, в рекомендованную установку не входит (ipv6.sh).
bash "$HERE/ipv6.sh" $([ "$KEEP_IPV6" = 1 ] && echo --keep)
# Наблюдаемая активность устройств: каждую минуту новые рукопожатия → /var/log/mars-vpn.log, хранение 12 месяцев.
install -m 750 "$HERE/log-handshakes.sh" /usr/local/sbin/mars-vpn-log.sh
echo '* * * * * root /usr/local/sbin/mars-vpn-log.sh' > /etc/cron.d/mars-vpn
printf '/var/log/mars-vpn.log {\n  monthly\n  rotate 12\n  compress\n  missingok\n  notifempty\n}\n' > /etc/logrotate.d/mars-vpn
echo "VPN запущен на UDP ${PORT}. Программа из VPN пока НЕ открыта."
echo "Следующий шаг (отдельно): sudo bash $HERE/../access/app-access.sh --add-vpn"
echo "Затем доступ сотруднику: sudo bash $HERE/add-peer.sh <логин-латиницей>"
