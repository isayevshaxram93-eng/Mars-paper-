#!/usr/bin/env bash
# Бесперебойник (docs/30, п. 2): NUT на сервере. ИБП подключён к серверу кабелем USB.
#   sudo LAN_IP=192.168.110.50 bash setup-nut.sh
# При работе от батареи и низком заряде сервер корректно останавливает программу и базу (docker stop), затем
# выключается сам. NAS получает тот же сигнал по сети (режим netserver) и выключается раньше или вместе с сервером.
# Автозапуск после восстановления питания — в BIOS сервера: «Restore on AC Power Loss = Power On» (и так же в NAS).
# Пароль NUT генерируется и хранится только в /etc/nut (права 640), на экран не выводится.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Нужны права root (sudo)"; exit 1; }
LAN_IP="${LAN_IP:-}"
[ -n "$LAN_IP" ] || { echo "Укажите адрес сервера: sudo LAN_IP=192.168.110.50 bash setup-nut.sh"; exit 1; }
apt-get update -qq && apt-get install -y -qq nut >/dev/null
PW=$(openssl rand -hex 16)
cat > /etc/nut/nut.conf <<'C'
MODE=netserver
C
cat > /etc/nut/ups.conf <<'C'
[ups]
  driver = usbhid-ups
  port = auto
  desc = "ИБП сервера Mars Paper"
  # Сигнал «разряжено» раньше заводского: при остатке 40 % или 5 минут — время на остановку программы и базы.
  override.battery.charge.low = 40
  override.battery.runtime.low = 300
  # Возврат света ДО полного разряда: без этого сервер, уже выключившийся, так и остался бы выключенным —
  # ИБП не прерывал питание, и настройка BIOS «включение после подачи питания» не срабатывает.
  # Поэтому в конце выключения (флаг /etc/killpower) ИБП получает команду: через offdelay секунд снять питание
  # с розеток, а когда сеть есть — подать снова через ondelay. Сервер и NAS видят «пропадание и возврат»
  # питания и включаются сами. ВНИМАНИЕ: 120/180 — временная заготовка, а не гарантия автоматического запуска.
  # Значения и саму поддержку команд задать и проверить только после выбора конкретной модели ИБП:
  # документация производителя, список совместимости NUT, upscmd -l ups, сценарии проверки из docs/30, п. 2.4.
  offdelay = 120
  ondelay = 180
C
cat > /etc/nut/upsd.conf <<C
# Только localhost и офисный адрес сервера: NAS подключается как клиент.
LISTEN 127.0.0.1 3493
LISTEN ${LAN_IP} 3493
C
cat > /etc/nut/upsd.users <<C
[upsmon]
  password = ${PW}
  upsmon primary
# NAS Synology подключается к «сетевому ИБП» только с фиксированными именем ups, пользователем monuser
# и паролем secret (так устроен DSM). Поэтому порт 3493 на сервере открыть ТОЛЬКО для адреса NAS
# (ufw allow from <IP NAS> to any port 3493 proto tcp), этот пользователь может лишь читать состояние ИБП.
[monuser]
  password = secret
  upsmon secondary
C
cat > /etc/nut/upsmon.conf <<C
MONITOR ups@localhost 1 upsmon ${PW} primary
MINSUPPLIES 1
SHUTDOWNCMD "/usr/local/sbin/mars-shutdown.sh"
POWERDOWNFLAG /etc/killpower
FINALDELAY 5
C
cat > /usr/local/sbin/mars-shutdown.sh <<'C'
#!/bin/sh
# Корректная остановка: сначала программа и база (данные записываются на диск), затем система.
cd /opt/mars-paper/deploy 2>/dev/null && docker compose stop --timeout 60
/sbin/shutdown -h +0
C
chmod 750 /usr/local/sbin/mars-shutdown.sh
chown root:nut /etc/nut/*.conf /etc/nut/upsd.users && chmod 640 /etc/nut/*.conf /etc/nut/upsd.users
systemctl enable --now nut-server nut-monitor
sleep 3
upsc ups@localhost 2>/dev/null | grep -E '^(device.model|battery.charge|battery.runtime|ups.status):' || echo "ИБП не найден — проверьте кабель USB"
echo "Готово. Проверка отключения питания — по docs/30 в согласованное время, программа будет остановлена."
