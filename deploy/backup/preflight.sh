#!/bin/sh
# Предварительная проверка хранилища копий (docs/30, п. 3): отвечает ли оно и подходят ли пароли.
# Ничего не создаёт и не меняет. Время ограничено: PREFLIGHT_TIMEOUT_S (по умолчанию 60 с) — недоступный NAS,
# который молча отбрасывает пакеты, не должен останавливать установку на десятки минут (restic повторяет попытки).
# Коды: 0 — можно продолжать; 2 — нет ответа за отведённое время; 3 — нет соединения (адрес, порт, служба);
#       4 — неверный логин, пароль записи или путь (401/403);
#       5 — хранилище есть, но пароль шифрования RESTIC_PASSWORD другой; 6 — имя не найдено; 7 — прочая ошибка.
set -u
: "${RESTIC_REPOSITORY:?не задан RESTIC_REPOSITORY}" "${RESTIC_PASSWORD:?не задан RESTIC_PASSWORD}"
T=${PREFLIGHT_TIMEOUT_S:-60}
# Адрес без пароля — для сообщений.
WHERE=$(printf '%s' "$RESTIC_REPOSITORY" | sed -E 's#(://)[^/@]*@#\1#')
clean() { sed -E 's#(://)[^/@ ]*@#\1#g' | tail -n 3; }

# Быстрая проверка связи для хранилища на NAS (rest:), не дольше 10 с и без пароля: restic при сетевой ошибке
# повторяет попытки, и закрытый порт или неверный адрес выяснились бы только к концу предела (стенд 16.11.2026).
case "$RESTIC_REPOSITORY" in rest:http://*|rest:https://*)
  BASE=$(printf '%s' "${RESTIC_REPOSITORY#rest:}" | sed -E 's#^(https?://)([^/@]*@)?([^/]+).*#\1\3/#')
  NET_T=${PREFLIGHT_NET_TIMEOUT_S:-10}; [ "$NET_T" -le "$T" ] || NET_T=$T
  crc=0; cerr=$(curl -sS -k -m "$NET_T" -o /dev/null "$BASE" 2>&1) || crc=$?
  case "$crc" in
    0|22) ;;  # ответ получен (любой код HTTP) — дальше проверяет restic
    6) echo "ОСТАНОВЛЕНО: имя узла из RESTIC_REPOSITORY не найдено ($WHERE)"; exit 6;;
    7) # curl 8 не различает в тексте «порт закрыт» и «нет маршрута» — причины перечислены вместе.
       echo "ОСТАНОВЛЕНО: нет соединения с $WHERE — NAS выключен, неверный адрес или порт, служба хранилища не запущена"
       echo "($(printf '%s' "$cerr" | sed -E 's/^curl: \([0-9]+\) //' | head -c 160))"; exit 3;;
    28) echo "ОСТАНОВЛЕНО: $WHERE не ответило за $NET_T с — NAS выключен, неверный адрес или порт закрыт межсетевым экраном"; exit 2;;
    *) echo "ОСТАНОВЛЕНО: $WHERE — ошибка связи (curl $crc: $(printf '%s' "$cerr" | head -c 160))"; exit 2;;
  esac;;
esac

rc=0; out=$(timeout -k 5 "$T" /usr/bin/restic cat config 2>&1 >/dev/null) || rc=$?
if [ "$rc" = 0 ]; then
  echo "OK: хранилище $WHERE отвечает, пароль записи и пароль шифрования подходят"; exit 0
fi
case "$out" in
  *"unexpected HTTP response (401)"*|*"401 Unauthorized"*)
    echo "ОСТАНОВЛЕНО: $WHERE ответило 401 — неверный логин, пароль записи или путь в RESTIC_REPOSITORY"
    echo "(на NAS с --private-repos путь хранилища обязательно совпадает с именем пользователя: …/mars-backup)"; exit 4;;
  *"unexpected HTTP response (403)"*|*"403 Forbidden"*)
    echo "ОСТАНОВЛЕНО: $WHERE ответило 403 — путь хранилища не совпадает с именем пользователя (--private-repos)"; exit 4;;
  *"wrong password or no key found"*)
    echo "ОСТАНОВЛЕНО: хранилище $WHERE есть, но RESTIC_PASSWORD к нему не подходит (это чужое или старое хранилище)"; exit 5;;
  *"repository does not exist"*)
    echo "OK: $WHERE отвечает, хранилище пока пустое — его создаст первая копия"; exit 0;;
  *"connection refused"*)
    echo "ОСТАНОВЛЕНО: $WHERE — порт закрыт (NAS включён, но служба хранилища не запущена или порт другой)"; exit 3;;
  *"no such host"*|*"server misbehaving"*)
    echo "ОСТАНОВЛЕНО: имя узла из RESTIC_REPOSITORY не найдено ($WHERE)"; exit 6;;
esac
if [ "$rc" = 124 ] || [ "$rc" = 137 ] || [ "$rc" = 143 ]; then
  echo "ОСТАНОВЛЕНО: $WHERE не ответило за $T с — NAS выключен, неверный адрес или порт закрыт межсетевым экраном"; exit 2
fi
case "$out" in
  *"no route to host"*|*"i/o timeout"*|*"network is unreachable"*|*"context deadline exceeded"*)
    echo "ОСТАНОВЛЕНО: $WHERE недоступно (нет связи с NAS)"; echo "$out" | clean; exit 2;;
esac
echo "ОСТАНОВЛЕНО: хранилище $WHERE — ошибка restic (код $rc):"; echo "$out" | clean
exit 7
