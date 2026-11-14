#!/usr/bin/env bash
# VPN для работы из дома и с мобильного интернета (docs/30): WireGuard на офисном сервере (Ubuntu 24.04).
# Сотрудник через VPN видит ТОЛЬКО сервер программы (не всю офисную сеть). База данных наружу не открывается.
# Нужен входящий UDP-порт 51820 с публичного адреса офиса на сервер — при CGNAT провайдера не работает (docs/30, п. 6).
#   sudo bash install.sh --endpoint <публичный IP или имя> --lan-ip <адрес сервера в офисе>
set -euo pipefail
ENDPOINT=""; LAN_IP=""; PORT=51820; NET=10.66.0; KEEP_IPV6=0
while [ $# -gt 0 ]; do case "$1" in --endpoint) ENDPOINT="$2"; shift 2;; --lan-ip) LAN_IP="$2"; shift 2;; --port) PORT="$2"; shift 2;; --keep-ipv6) KEEP_IPV6=1; shift;; *) shift;; esac; done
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
# Межсетевой экран: VPN-порт открыт, SSH — только из сети офиса.
# Два правила ufw для 80/443 ниже на программу НЕ действуют: Docker обходит ufw (стенд 14.11.2026). Источники
# подключений к 80/443 ограничены только тем, откуда трафик доходит до LAN_IP, и правилами DOCKER-USER для VPN.
LAN_NET=$(ip -o -f inet addr show | awk -v ip="$LAN_IP" '$4 ~ "^"ip"/" {print $4}' | head -n1)
ufw allow "${PORT}/udp" comment 'WireGuard Mars Paper'
[ -n "$LAN_NET" ] && ufw allow from "$LAN_NET" to any port 443 proto tcp comment 'Mars Paper LAN'
[ -n "$LAN_NET" ] && ufw allow from "$LAN_NET" to any port 80 proto tcp comment 'Mars Paper LAN'
[ -n "$LAN_NET" ] && ufw allow from "$LAN_NET" to any port 22 proto tcp comment 'SSH LAN'
ufw allow in on wg0 to any port 443 proto tcp comment 'Mars Paper VPN'
ufw allow in on wg0 to any port 80 proto tcp comment 'Mars Paper VPN'
ufw default deny routed
# Ограничение «через VPN — только программа» должен обеспечивать СЕРВЕР, а не настройка на телефоне сотрудника
# (проверены на стенде 14.11.2026, docs/31; на офисном сервере изоляцию сервера, контейнеров и сети офиса
# проверить повторно — docs/30, п. 5):
# AllowedIPs в файле клиента сотрудник может изменить, поэтому решают правила ниже.
# Docker публикует порты 80/443 в обход обычных правил ufw (через FORWARD), поэтому правила ставятся в цепочку
# DOCKER-USER, которую Docker проверяет первой: из wg0 разрешены только программа (LAN_IP:80/443) и ответы,
# всё остальное (другие компьютеры офиса, роутеры, NAS, контейнер базы) отбрасывается и пишется в журнал.
# Доступ из wg0 к самому серверу (SSH, NUT и др.) закрыт политикой ufw по умолчанию «deny incoming».
if ! grep -q 'Mars Paper VPN: DOCKER-USER' /etc/ufw/after.rules; then
  cat >> /etc/ufw/after.rules <<RULES

# Mars Paper VPN: DOCKER-USER (docs/30, п. 5)
*filter
:DOCKER-USER - [0:0]
-A DOCKER-USER -i wg0 -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A DOCKER-USER -i wg0 -p tcp -m conntrack --ctorigdst ${LAN_IP} --ctorigdstport 443 -j RETURN
-A DOCKER-USER -i wg0 -p tcp -m conntrack --ctorigdst ${LAN_IP} --ctorigdstport 80 -j RETURN
-A DOCKER-USER -i wg0 -m limit --limit 6/min -j LOG --log-prefix "mars-vpn-drop: "
-A DOCKER-USER -i wg0 -j DROP
COMMIT
RULES
fi
ufw --force enable
ufw reload
# IPv6: отключается (рекомендованная установка, проверено на стенде 14.11.2026; нужна перезагрузка).
# --keep-ipv6 — НЕ ПРОВЕРЕН, в рекомендованную установку не входит (ipv6.sh).
bash "$(dirname "$0")/ipv6.sh" $([ "$KEEP_IPV6" = 1 ] && echo --keep)
# Наблюдаемая активность устройств: каждую минуту новые рукопожатия → /var/log/mars-vpn.log, хранение 12 месяцев.
install -m 750 "$(dirname "$0")/log-handshakes.sh" /usr/local/sbin/mars-vpn-log.sh
echo '* * * * * root /usr/local/sbin/mars-vpn-log.sh' > /etc/cron.d/mars-vpn
printf '/var/log/mars-vpn.log {\n  monthly\n  rotate 12\n  compress\n  missingok\n  notifempty\n}\n' > /etc/logrotate.d/mars-vpn
echo "VPN запущен на UDP ${PORT}. Сотрудник: sudo bash add-peer.sh <логин-латиницей>"
