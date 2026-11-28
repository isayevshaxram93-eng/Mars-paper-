#!/usr/bin/env bash
# IPv6 на офисном сервере (docs/30, п. 5). Вызывается из install.sh; можно запускать отдельно.
#   sudo bash ipv6.sh            — IPv6 ОТКЛЮЧИТЬ (по умолчанию: программа и VPN работают только по IPv4)
#   sudo bash ipv6.sh --keep     — IPv6 оставить. НЕ ПРОВЕРЕН на стенде и НЕ входит в рекомендованную установку:
#                                 использовать только по отдельному решению и после собственной проверки изоляции.
# В обоих случаях для IPv6 ставится то же правило, что и для IPv4: из wg0 в обход сервера — ничего
# (цепочка DOCKER-USER для IPv6, ufw after6.rules). Найдено на стенде 14.11.2026: эта цепочка была пуста.
# Входящие по IPv6 к самому серверу и так закрыты политикой ufw «deny incoming» (разрешён только VPN-порт).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Нужны права root (sudo)"; exit 1; }
MODE=off; [ "${1:-}" = "--keep" ] && MODE=keep

if ! grep -q 'Mars Paper VPN: DOCKER-USER v6' /etc/ufw/after6.rules; then
  cat >> /etc/ufw/after6.rules <<'RULES'

# Mars Paper VPN: DOCKER-USER v6 (docs/30, section 5): nothing from VPN to containers or network over IPv6
*filter
:DOCKER-USER - [0:0]
-A DOCKER-USER -i wg0 -j DROP
COMMIT
RULES
fi
# Только ASCII в after6.rules: «ufw default …» падает на кириллице (стенд 16.11.2026); старый комментарий заменяется.
sed -i 's|^# Mars Paper VPN: DOCKER-USER v6 .*|# Mars Paper VPN: DOCKER-USER v6 (docs/30, section 5): nothing from VPN to containers or network over IPv6|' /etc/ufw/after6.rules

GRUBCFG=/etc/default/grub.d/60-mars-ipv6.cfg
if [ "$MODE" = off ]; then
  # 1) Сразу, до перезагрузки: sysctl на всех интерфейсах.
  cat > /etc/sysctl.d/60-mars-ipv6-off.conf <<'SYS'
# Mars Paper (docs/30): IPv6 не используется.
net.ipv6.conf.all.disable_ipv6 = 1
net.ipv6.conf.default.disable_ipv6 = 1
SYS
  sysctl -q --system 2>/dev/null || true
  for i in /proc/sys/net/ipv6/conf/*/disable_ipv6; do [ -w "$i" ] && echo 1 > "$i" || true; done
  # 2) Надолго: параметр ядра. Одного sysctl недостаточно — systemd-networkd (netplan) при загрузке снова
  #    включает IPv6 на сетевом интерфейсе (проверено на стенде 14.11.2026).
  echo 'GRUB_CMDLINE_LINUX_DEFAULT="$GRUB_CMDLINE_LINUX_DEFAULT ipv6.disable=1"' > "$GRUBCFG"
  update-grub >/dev/null 2>&1
  # 3) ufw без IPv6 (иначе при ядре без IPv6 он выдаёт ошибки при загрузке правил).
  sed -i 's/^IPV6=.*/IPV6=no/' /etc/default/ufw
  echo "IPv6 отключён сейчас и после перезагрузки (ipv6.disable=1). НУЖНА ПЕРЕЗАГРУЗКА, затем проверка: ip -6 addr — пусто."
  echo "Включить обратно: bash ipv6.sh --keep и перезагрузить."
else
  rm -f /etc/sysctl.d/60-mars-ipv6-off.conf "$GRUBCFG"
  update-grub >/dev/null 2>&1
  sed -i 's/^IPV6=.*/IPV6=yes/' /etc/default/ufw
  echo "IPv6 оставлен (после перезагрузки); изоляция VPN для IPv6 — в after6.rules."
fi
ufw reload >/dev/null
echo "Проверка: ip -6 addr (при отключении — пусто), с другого компьютера — нет ответа по IPv6."
