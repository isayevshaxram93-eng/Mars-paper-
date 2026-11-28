#!/usr/bin/env bash
# Доступ к программе (80/443) — только из разрешённых сетей офиса и из VPN (docs/30, п. 5). Вызывается из install.sh;
# можно запускать отдельно, чтобы изменить список сетей:
#   sudo bash app-access.sh --allow-net 192.168.110.0/24            (через запятую — несколько сетей офиса)
# Почему так (проверено на стенде 14.11.2026):
#  - Docker публикует 80/443 в обход обычных правил ufw — «ufw allow from <сеть> to any port 443» не действует;
#  - привязка порта к LAN_IP ограничивает только адрес прослушивания, а не источники подключений;
#  - если объявить цепочку DOCKER-USER в /etc/ufw/after.rules, «ufw reload» очищает её целиком, вместе с чужими
#    правилами. Поэтому правила живут в своих цепочках MARS-SERVER и MARS-APP (их заполняет ufw при загрузке и reload),
#    а в DOCKER-USER ставится только переход в MARS-SERVER (служба mars-docker-user — после запуска Docker).
# SSH (22) это не затрагивает: он ограничен обычным правилом ufw (только сеть офиса).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Нужны права root (sudo)"; exit 1; }
NETS=""
while [ $# -gt 0 ]; do case "$1" in --allow-net) NETS="$2"; shift 2;; *) shift;; esac; done
. /etc/wireguard/mars.env   # LAN_IP — адрес программы
mkdir -p /etc/mars-paper
[ -n "$NETS" ] || NETS=$(cat /etc/mars-paper/app-allow-nets 2>/dev/null || true)
[ -n "$NETS" ] || { echo "Укажите --allow-net <сеть офиса, например 192.168.110.0/24>"; exit 1; }
for n in ${NETS//,/ }; do [[ "$n" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}/[0-9]{1,2}$ ]] || { echo "Неверная сеть: $n"; exit 1; }; done
echo "$NETS" > /etc/mars-paper/app-allow-nets

RULES=/etc/ufw/after.rules
cp -p "$RULES" "$RULES.mars-bak"
# Убрать прежние блоки Mars Paper (в т.ч. старый блок VPN, объявлявший DOCKER-USER).
awk '
  /^# Mars Paper VPN: DOCKER-USER/ { skip = "old"; next }   # старый блок install.sh — до своей строки COMMIT
  /^# BEGIN Mars Paper/            { skip = "new"; next }   # блок этого сценария — до «# END Mars Paper»
  skip == "old" { if ($0 == "COMMIT") skip = ""; next }
  skip == "new" { if ($0 ~ /^# END Mars Paper/) skip = ""; next }
  { print }
' "$RULES.mars-bak" | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}' > "$RULES.tmp"
{
  cat "$RULES.tmp"
  echo ""
  echo "# BEGIN Mars Paper (docs/30, п. 5) — создаётся office/vpn/app-access.sh, вручную не править"
  echo "*filter"
  echo ":MARS-SERVER - [0:0]"
  echo ":MARS-APP - [0:0]"
  echo "# Новые соединения с программой (LAN_IP:443/80) — проверка источника в MARS-APP"
  echo "-A MARS-SERVER -p tcp -m conntrack --ctstate NEW --ctorigdst ${LAN_IP} --ctorigdstport 443 -j MARS-APP"
  echo "-A MARS-SERVER -p tcp -m conntrack --ctstate NEW --ctorigdst ${LAN_IP} --ctorigdstport 80 -j MARS-APP"
  echo "# Из VPN — только программа и ответы; всё остальное (сеть офиса, NAS, контейнеры) — отбрасывается"
  echo "-A MARS-SERVER -i wg0 -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  echo "-A MARS-SERVER -i wg0 -p tcp -m conntrack --ctorigdst ${LAN_IP} --ctorigdstport 443 -j RETURN"
  echo "-A MARS-SERVER -i wg0 -p tcp -m conntrack --ctorigdst ${LAN_IP} --ctorigdstport 80 -j RETURN"
  echo "-A MARS-SERVER -i wg0 -m limit --limit 6/min -j LOG --log-prefix \"mars-vpn-drop: \""
  echo "-A MARS-SERVER -i wg0 -j DROP"
  echo "# Разрешённые источники программы: VPN и сети офиса"
  echo "-A MARS-APP -i wg0 -j RETURN"
  for n in ${NETS//,/ }; do echo "-A MARS-APP -s ${n} -j RETURN"; done
  echo "-A MARS-APP -m limit --limit 6/min -j LOG --log-prefix \"mars-app-drop: \""
  echo "-A MARS-APP -j DROP"
  echo "COMMIT"
  echo "# END Mars Paper"
} > "$RULES"
rm -f "$RULES.tmp"

cat > /usr/local/sbin/mars-docker-user.sh <<'SCRIPT'
#!/bin/sh
# Создан app-access.sh (docs/30): переход из DOCKER-USER в правила Mars Paper. Без цепочки MARS-SERVER — ошибка
# (не оставлять программу без ограничений молча).
iptables -n -L MARS-SERVER >/dev/null 2>&1 || ufw reload >/dev/null
iptables -n -L MARS-SERVER >/dev/null 2>&1 || { echo "нет цепочки MARS-SERVER — правила доступа не применены" >&2; exit 1; }
iptables -n -L DOCKER-USER >/dev/null 2>&1 || { echo "нет цепочки DOCKER-USER (Docker не запущен?)" >&2; exit 1; }
while iptables -D DOCKER-USER -j MARS-SERVER 2>/dev/null; do :; done
iptables -I DOCKER-USER 1 -j MARS-SERVER
SCRIPT
chmod 750 /usr/local/sbin/mars-docker-user.sh
cat > /etc/systemd/system/mars-docker-user.service <<'UNIT'
[Unit]
Description=Mars Paper: правила доступа к программе и VPN в цепочке DOCKER-USER
After=docker.service ufw.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/mars-docker-user.sh

[Install]
WantedBy=docker.service multi-user.target
UNIT
systemctl daemon-reload
ufw reload >/dev/null
systemctl enable mars-docker-user.service >/dev/null 2>&1
systemctl restart mars-docker-user.service
echo "Разрешены: VPN (wg0) и сети офиса: ${NETS}. Правила:"
iptables -S MARS-APP
