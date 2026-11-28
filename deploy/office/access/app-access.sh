#!/usr/bin/env bash
# Доступ к программе (80/443) — ОБЯЗАТЕЛЬНЫЙ отдельный шаг офисной установки (docs/30, п. 4). От VPN не зависит.
#
#   sudo bash app-access.sh --allow-net 192.168.10.0/24[,…] [--ssh-net 192.168.10.0/24[,…]]
#        задать доверенные сети и применить. Программу открывают только они, остальные источники — нет.
#        --ssh-net — откуда разрешён SSH администратора (по умолчанию — те же сети, что --allow-net).
#   sudo bash app-access.sh --add-vpn      после установки VPN (office/vpn/install.sh) — отдельно разрешить программу из VPN
#   sudo bash app-access.sh --remove-vpn   убрать разрешение VPN (сам VPN не трогается)
#   sudo bash app-access.sh                применить заново сохранённые настройки (например, после смены LAN_IP в deploy/.env)
#   sudo bash app-access.sh --status       показать настройки и действующие правила
#   … --check                              только проверить параметры (сети, LAN_IP, защиту SSH), ничего не менять
#
# Адрес программы (LAN_IP) берётся из deploy/.env — тот же, на котором слушает веб-служба. Настройки сохраняются
# в /etc/mars-paper/access.env.
#
# ВАЖНО: правило пропускает ПОДСЕТЬ целиком. Если гости и сотрудники в одной подсети, разрешение этой подсети гостей
# не отделяет. Гостевой Wi-Fi — только отдельная сеть с проверенной изоляцией, и её в --allow-net не указывать.
#
# Почему так (проверено на стенде 14.11.2026):
#  - Docker публикует 80/443 в обход обычных правил ufw — «ufw allow from <сеть> to any port 443» не действует;
#  - привязка порта к LAN_IP ограничивает только адрес прослушивания, а не источники подключений;
#  - если объявить цепочку DOCKER-USER в /etc/ufw/after.rules, «ufw reload» очищает её целиком, вместе с чужими
#    правилами. Поэтому правила живут в своих цепочках MARS-SERVER и MARS-APP (их заполняет ufw при загрузке и reload),
#    а в DOCKER-USER ставится только переход в MARS-SERVER (служба mars-docker-user — после запуска Docker).
# Ограничение «из VPN — только программа» стоит в MARS-SERVER всегда, даже без VPN: если VPN поставят позже,
# его клиенты не получат ничего, пока не выполнено --add-vpn.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Нужны права root (sudo)"; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="${MARS_ENV_FILE:-$HERE/../../.env}"
CONF=/etc/mars-paper/access.env
VPN_IF=wg0

ALLOW_NETS=""; SSH_NETS=""; VPN=""; MODE=apply
while [ $# -gt 0 ]; do case "$1" in
  --allow-net) ALLOW_NETS="${2:?}"; shift 2;;
  --ssh-net) SSH_NETS="${2:?}"; shift 2;;
  --add-vpn) VPN=1; shift;;
  --remove-vpn) VPN=0; shift;;
  --status) MODE=status; shift;;
  --check) MODE=check; shift;;
  *) echo "Неизвестный параметр: $1"; exit 1;;
esac; done

# Сохранённые настройки; переход со старого app-access.sh (v0.1.0-rc1: /etc/mars-paper/app-allow-nets, VPN — всегда).
S_ALLOW=""; S_SSH=""; S_VPN=0
if [ -f "$CONF" ]; then
  S_ALLOW=$(sed -n 's/^ALLOW_NETS=//p' "$CONF"); S_SSH=$(sed -n 's/^SSH_NETS=//p' "$CONF"); S_VPN=$(sed -n 's/^VPN=//p' "$CONF")
elif [ -f /etc/mars-paper/app-allow-nets ]; then
  S_ALLOW=$(cat /etc/mars-paper/app-allow-nets); S_SSH="$S_ALLOW"; [ -e /etc/wireguard/wg0.conf ] && S_VPN=1
fi

if [ "$MODE" = status ]; then
  echo "== Настройки ($CONF)"; cat "$CONF" 2>/dev/null || echo "не заданы — шаг доступа не выполнен"
  echo "== Адрес программы (LAN_IP из $ENV_FILE): $(sed -n 's/^LAN_IP=//p' "$ENV_FILE" 2>/dev/null)"
  echo "== Разрешённые источники программы (MARS-APP)"; iptables -S MARS-APP 2>/dev/null || echo "цепочки нет"
  echo "== Переход из DOCKER-USER"; iptables -S DOCKER-USER 2>/dev/null | grep -- '-j MARS-SERVER' || echo "НЕТ — правила не действуют"
  echo "== Служба mars-docker-user: $(systemctl is-active mars-docker-user 2>/dev/null)"
  echo "== ufw: $(ufw status | head -n1)"; ufw status | grep -E '^22(/tcp)? ' || echo "правил SSH нет"
  exit 0
fi

ALLOW_NETS="${ALLOW_NETS:-$S_ALLOW}"
SSH_NETS="${SSH_NETS:-${S_SSH:-$ALLOW_NETS}}"
VPN="${VPN:-${S_VPN:-0}}"
[ -n "$ALLOW_NETS" ] || { echo "Укажите доверенные сети: --allow-net <сеть офиса, например 192.168.10.0/24>"; exit 1; }

# --- Проверки до каких-либо изменений ---
ip2int() { local IFS=.; set -- $1; echo $(( ($1 << 24) | ($2 << 16) | ($3 << 8) | $4 )); }
valid_ip() { [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  local o; for o in "${BASH_REMATCH[@]:1}"; do [ "$o" -le 255 ] || return 1; done; }
check_nets() { local n ip bits
  for n in ${1//,/ }; do
    ip=${n%/*}; bits=${n#*/}
    [[ "$n" =~ ^[0-9.]+/[0-9]{1,2}$ ]] && valid_ip "$ip" && [ "$bits" -le 32 ] \
      || { echo "Неверная сеть ($2): $n — нужен вид 192.168.10.0/24 или 192.168.10.25/32"; exit 1; }
    [ "$bits" -ge 8 ] || { echo "Слишком широкая сеть ($2): $n — так разрешается почти любой источник"; exit 1; }
    [ "$bits" -ge 16 ] || echo "ВНИМАНИЕ: широкая сеть ($2): $n — проверьте, что в ней нет посторонних устройств"
  done; }
in_nets() { local ip n base bits mask
  ip=$(ip2int "$1")
  for n in ${2//,/ }; do base=$(ip2int "${n%/*}"); bits=${n#*/}
    mask=$(( (0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF ))
    [ $(( ip & mask )) -eq $(( base & mask )) ] && return 0
  done; return 1; }

check_nets "$ALLOW_NETS" "--allow-net"
check_nets "$SSH_NETS" "--ssh-net"
[[ "$VPN" =~ ^[01]$ ]] || { echo "Повреждён $CONF (VPN=$VPN)"; exit 1; }
LAN_IP=$(sed -n 's/^LAN_IP=//p' "$ENV_FILE" 2>/dev/null | tail -n1)
valid_ip "$LAN_IP" || { echo "В $ENV_FILE нет корректного LAN_IP — сначала настройте deploy/.env"; exit 1; }
ip -4 -o addr show | grep -q " ${LAN_IP}/" || { echo "Адреса LAN_IP=$LAN_IP нет на сервере (ip -4 addr). Исправьте deploy/.env или сеть"; exit 1; }
command -v ufw >/dev/null || { echo "Нет ufw (apt-get install ufw)"; exit 1; }
if [ "$VPN" = 1 ] && ! ip link show "$VPN_IF" >/dev/null 2>&1; then
  echo "VPN ($VPN_IF) не установлен — разрешать нечего. Сначала office/vpn/install.sh"; exit 1
fi
# Не лишить администратора SSH: если сценарий запущен по SSH, адрес администратора должен входить в --ssh-net.
# sudo по умолчанию убирает SSH_CONNECTION из окружения — тогда адрес берётся из окружения родительских процессов.
ssh_conn() { local pid=$$ i v
  [ -n "${SSH_CONNECTION:-}" ] && { echo "$SSH_CONNECTION"; return; }
  for i in $(seq 1 30); do
    v=$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^SSH_CONNECTION=//p' | head -n1)
    [ -n "$v" ] && { echo "$v"; return; }
    pid=$(awk '{print $4}' "/proc/$pid/stat" 2>/dev/null || echo 1)
    [ "${pid:-1}" -gt 1 ] || return 0
  done; }
SSH_CONN=$(ssh_conn)
if [ -n "$SSH_CONN" ]; then
  ADMIN_IP=${SSH_CONN%% *}
  if valid_ip "$ADMIN_IP" && ! in_nets "$ADMIN_IP" "$SSH_NETS"; then
    echo "Вы подключены по SSH с $ADMIN_IP, а он не входит в --ssh-net ($SSH_NETS)."
    echo "После применения вход по SSH с этого адреса был бы закрыт. Остановлено, ничего не изменено."; exit 1
  fi
fi

if [ "$MODE" = check ]; then
  echo "Проверка пройдена: LAN_IP=$LAN_IP, сети программы $ALLOW_NETS, SSH $SSH_NETS, VPN=$VPN. Ничего не изменено."; exit 0
fi

# --- Применение ---
mkdir -p /etc/mars-paper
printf 'ALLOW_NETS=%s\nSSH_NETS=%s\nVPN=%s\n' "$ALLOW_NETS" "$SSH_NETS" "$VPN" > "$CONF.tmp" && mv "$CONF.tmp" "$CONF"
rm -f /etc/mars-paper/app-allow-nets   # прежний формат (v0.1.0-rc1)

# SSH администратора: сначала разрешить, потом (если нужно) включить ufw. Прежние правила SSH не удаляются —
# их убирают вручную после проверки входа с новых адресов (смена сети при перевозке).
for n in ${SSH_NETS//,/ }; do ufw allow from "$n" to any port 22 proto tcp comment 'SSH admin Mars Paper' >/dev/null; done

if [ "$VPN" = 1 ]; then VPN_NOTE="trusted networks and VPN (added separately: --add-vpn)"; else VPN_NOTE="trusted networks only, VPN not allowed"; fi
RULES=/etc/ufw/after.rules
cp -p "$RULES" "$RULES.mars-bak"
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
  # Только ASCII: «ufw default …» переписывает after.rules в кодировке ASCII и падает на кириллице (стенд 16.11.2026).
  echo "# BEGIN Mars Paper (docs/30, section 4) - written by office/access/app-access.sh, do not edit by hand"
  echo "*filter"
  echo ":MARS-SERVER - [0:0]"
  echo ":MARS-APP - [0:0]"
  echo "# New connections to the program (LAN_IP:443/80) - source is checked in MARS-APP"
  echo "-A MARS-SERVER -p tcp -m conntrack --ctstate NEW --ctorigdst ${LAN_IP} --ctorigdstport 443 -j MARS-APP"
  echo "-A MARS-SERVER -p tcp -m conntrack --ctstate NEW --ctorigdst ${LAN_IP} --ctorigdstport 80 -j MARS-APP"
  echo "# From VPN (${VPN_IF}) - only the program and replies, everything else is dropped. Always present, even without VPN"
  echo "-A MARS-SERVER -i ${VPN_IF} -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN"
  echo "-A MARS-SERVER -i ${VPN_IF} -p tcp -m conntrack --ctorigdst ${LAN_IP} --ctorigdstport 443 -j RETURN"
  echo "-A MARS-SERVER -i ${VPN_IF} -p tcp -m conntrack --ctorigdst ${LAN_IP} --ctorigdstport 80 -j RETURN"
  echo "-A MARS-SERVER -i ${VPN_IF} -m limit --limit 6/min -j LOG --log-prefix \"mars-vpn-drop: \""
  echo "-A MARS-SERVER -i ${VPN_IF} -j DROP"
  echo "# Allowed sources of the program: ${VPN_NOTE}"
  if [ "$VPN" = 1 ]; then echo "-A MARS-APP -i ${VPN_IF} -j RETURN"; fi
  for n in ${ALLOW_NETS//,/ }; do echo "-A MARS-APP -s ${n} -j RETURN"; done
  echo "-A MARS-APP -m limit --limit 6/min -j LOG --log-prefix \"mars-app-drop: \""
  echo "-A MARS-APP -j DROP"
  echo "COMMIT"
  echo "# END Mars Paper"
} > "$RULES"
rm -f "$RULES.tmp"
# Старый русский комментарий блока IPv6 (v0.1.0-rc1, office/vpn/ipv6.sh) — заменяется на ASCII, правила блока те же.
if [ -f /etc/ufw/after6.rules ] && grep -q '^# Mars Paper VPN: DOCKER-USER v6 ' /etc/ufw/after6.rules; then
  sed -i 's|^# Mars Paper VPN: DOCKER-USER v6 .*|# Mars Paper VPN: DOCKER-USER v6 (docs/30, section 5): nothing from VPN to containers or network over IPv6|' /etc/ufw/after6.rules
fi
if NA=$(grep -lP '[^\x00-\x7F]' /etc/ufw/*.rules 2>/dev/null) && [ -n "$NA" ]; then
  echo "ВНИМАНИЕ: в файлах ufw есть не-ASCII символы ($NA): команды «ufw default …» будут падать."
  echo "Сценарий заменяет только свои комментарии; остальные строки уберите вручную: grep -nP '[^\\x00-\\x7F]' $NA"
fi

cat > /usr/local/sbin/mars-docker-user.sh <<'SCRIPT'
#!/bin/sh
# Создан office/access/app-access.sh (docs/30): переход из DOCKER-USER в правила Mars Paper. Без цепочки MARS-SERVER —
# ошибка (не оставлять программу без ограничений молча).
iptables -n -L MARS-SERVER >/dev/null 2>&1 || ufw reload >/dev/null
iptables -n -L MARS-SERVER >/dev/null 2>&1 || { echo "нет цепочки MARS-SERVER — правила доступа не применены" >&2; exit 1; }
iptables -n -L DOCKER-USER >/dev/null 2>&1 || { echo "нет цепочки DOCKER-USER (Docker не запущен?)" >&2; exit 1; }
while iptables -D DOCKER-USER -j MARS-SERVER 2>/dev/null; do :; done
iptables -I DOCKER-USER 1 -j MARS-SERVER
SCRIPT
chmod 750 /usr/local/sbin/mars-docker-user.sh
cat > /etc/systemd/system/mars-docker-user.service <<'UNIT'
[Unit]
Description=Mars Paper: правила доступа к программе в цепочке DOCKER-USER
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

if ufw status | grep -q '^Status: active'; then
  ufw reload >/dev/null
else
  [ -z "${NA:-}" ] || { echo "ufw не включён: сначала уберите не-ASCII символы из $NA и запустите сценарий снова"; exit 1; }
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw --force enable >/dev/null
  echo "ufw включён: входящие запрещены, кроме SSH из ${SSH_NETS}."
fi
systemctl enable mars-docker-user.service >/dev/null 2>&1
systemctl restart mars-docker-user.service

if [ "$VPN" = 1 ]; then echo "Программа https://${LAN_IP} открыта только для: ${ALLOW_NETS} и VPN (${VPN_IF})."
else echo "Программа https://${LAN_IP} открыта только для: ${ALLOW_NETS}. VPN не разрешён."; fi
if [ "$VPN" = 0 ] && [ -e /etc/wireguard/wg0.conf ]; then echo "VPN установлен — чтобы открыть программу из VPN: --add-vpn."; fi
echo "SSH администратора разрешён из: ${SSH_NETS}. Прежние правила SSH не удалялись (ufw status numbered)."
echo "Правила:"; iptables -S MARS-APP
