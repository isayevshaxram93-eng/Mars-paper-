#!/usr/bin/env bash
# Хранилище копий на NAS (docs/30, п. 3): порт rest-server доступен ТОЛЬКО с разрешённых адресов.
#   sudo bash restrict-port.sh --allow 192.168.110.50            (адрес сервера Mars Paper; через запятую — несколько)
#   sudo bash restrict-port.sh --allow 192.168.110.50 --port 8000
# Зачем: Docker публикует порт контейнера в обход ufw (проверено на стенде 14.11.2026 — порт 8000 был открыт
# всей сети при включённом ufw). Правило ставится в цепочку DOCKER-USER, которую Docker проверяет первой.
# Для Linux-NAS с Docker и iptables. На Synology DSM — свой межсетевой экран, проверять на выбранной модели.
# Правила восстанавливаются после перезагрузки и перезапуска Docker (служба mars-nas-port).
set -euo pipefail
ALLOW=""; PORT=8000
while [ $# -gt 0 ]; do case "$1" in --allow) ALLOW="$2"; shift 2;; --port) PORT="$2"; shift 2;; *) shift;; esac; done
[ -n "$ALLOW" ] || { echo "Укажите --allow <адрес сервера Mars Paper>"; exit 1; }
[[ "$PORT" =~ ^[0-9]+$ ]] || { echo "Неверный порт"; exit 1; }
[ "$(id -u)" = 0 ] || { echo "Нужны права root (sudo)"; exit 1; }
for a in ${ALLOW//,/ }; do [[ "$a" =~ ^[0-9.]+(/[0-9]+)?$ ]] || { echo "Неверный адрес: $a"; exit 1; }; done

cat > /usr/local/sbin/mars-nas-port.sh <<SCRIPT
#!/bin/sh
# Создан restrict-port.sh (docs/30). Новые соединения на порт ${PORT} — только с: ${ALLOW}
set -e
iptables -N MARS-NAS 2>/dev/null || iptables -F MARS-NAS
for a in ${ALLOW//,/ }; do iptables -A MARS-NAS -s "\$a" -j RETURN; done
iptables -A MARS-NAS -m limit --limit 6/min -j LOG --log-prefix "mars-nas-drop: "
iptables -A MARS-NAS -j DROP
while iptables -D DOCKER-USER -p tcp -m conntrack --ctstate NEW --ctorigdstport ${PORT} -j MARS-NAS 2>/dev/null; do :; done
iptables -I DOCKER-USER 1 -p tcp -m conntrack --ctstate NEW --ctorigdstport ${PORT} -j MARS-NAS
SCRIPT
chmod 750 /usr/local/sbin/mars-nas-port.sh

cat > /etc/systemd/system/mars-nas-port.service <<'UNIT'
[Unit]
Description=Mars Paper: доступ к хранилищу копий только с сервера программы
After=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/mars-nas-port.sh

[Install]
WantedBy=docker.service multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now mars-nas-port.service
systemctl restart mars-nas-port.service
iptables -S MARS-NAS
echo "Готово: порт ${PORT} принимает новые соединения только с ${ALLOW}."
