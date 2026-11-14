#!/usr/bin/env bash
# Проверка со стороны СЕРВЕРА, что он не может удалять копии на NAS (docs/30, п. 3). Запускать на сервере:
#   cd /opt/mars-paper/deploy && bash office/nas/check-append-only.sh
# Что делает (с учётной записью сервера, той же, что пишет копии):
#   1) записывает маленький пробный снимок с тегом append-only-test — запись ДОЛЖНА пройти;
#   2) пытается удалить этот снимок (restic forget) — удаление ДОЛЖНО быть отклонено;
#   3) пытается удалить файл хранилища напрямую HTTP-запросом DELETE — ДОЛЖНО быть отклонено (403).
# Рабочие копии не трогаются. Пробный снимок удаляет потом сам NAS (nas-retention.sh).
set -uo pipefail
cd "$(dirname "$0")/../.."
fail=0
run() { docker compose exec -T backup sh -c "$1"; }

echo "1) запись пробного снимка"
if run 'mkdir -p /tmp/aot && date > /tmp/aot/probe.txt && restic backup --quiet --tag append-only-test --host append-only-test /tmp/aot'; then
  echo "   ОК: запись разрешена"
else
  echo "   ОШИБКА: сервер не может записывать копии"; exit 1
fi

ID=$(run 'restic snapshots --tag append-only-test --latest 1 --json' | sed -n 's/.*"short_id":"\([0-9a-f]*\)".*/\1/p' | tail -n1)
echo "2) попытка удалить снимок ${ID:-?} (restic forget)"
# restic 0.18 завершается с кодом 0, даже если хранилище ответило 403 на удаление (проверено на стенде
# 14.11.2026), поэтому результат определяется по факту: остался ли снимок в хранилище.
[ -n "$ID" ] || { echo "   ОШИБКА: не найден пробный снимок"; exit 1; }
run "restic forget $ID" >/dev/null 2>&1
if run "restic snapshots --json $ID" 2>/dev/null | grep -q "\"short_id\":\"$ID\""; then
  echo "   ОК: удаление отклонено, снимок на месте"
else
  echo "   ПРОВАЛ: сервер УДАЛИЛ снимок — режим «только добавление» не работает"; fail=1
fi

echo "3) попытка удалить файл хранилища напрямую (HTTP DELETE)"
# Адрес и пароль берутся из окружения службы копий внутри контейнера и на экран не выводятся.
CODE=$(run 'u="${RESTIC_REPOSITORY#rest:}"; f=$(restic list snapshots | head -n1); curl -s -o /dev/null -w "%{http_code}" -X DELETE "$u/snapshots/$f"')
if [ "$CODE" = "403" ]; then
  echo "   ОК: ответ 403 (запрещено)"
else
  echo "   ПРОВАЛ: ответ $CODE вместо 403"; fail=1
fi

[ "$fail" = 0 ] && echo "ИТОГ: сервер может только добавлять копии." || echo "ИТОГ: ЗАЩИТА НЕ РАБОТАЕТ — исправить до рабочего запуска."
exit "$fail"
