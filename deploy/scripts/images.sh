#!/usr/bin/env bash
# Проверенные образы Mars Paper в одном архиве (docs/30, п. 9) — чтобы на сервере не собирать их заново.
# Сборка из закреплённой основы возможна всегда, но пакеты Alpine (Chromium, клиент PostgreSQL, restic) при новой
# сборке могут оказаться новее проверенных. Архив содержит ровно те образы, что прошли проверку.
#
#   bash scripts/images.sh save <тег> <папка>    — на машине сборки: архив mars-paper-images-<тег>.tar.gz
#                                                  и контрольные суммы (.sha256, список образов .txt)
#   bash scripts/images.sh load <архив.tar.gz>   — на сервере: проверка суммы, docker load, проверка состава
#   bash scripts/images.sh check <тег>           — есть ли на сервере все образы этой версии
#   bash scripts/images.sh retag <проверенный тег> <тег выпуска> — те же образы под тегом выпуска, без сборки;
#                                                  только если файлы образов в двух тегах Git одинаковы
#
# В архиве: mars-paper-app, -web, -backup с тегом версии и образ базы (POSTGRES_IMAGE). Секретов и данных в образах
# нет: .env, база и копии — в томах и файлах сервера, не в образах. Образ хранилища для NAS — отдельный архив
# (save-nas), он ставится на NAS, а не на сервер.
set -euo pipefail
cd "$(dirname "$0")/.."
PG=$(sed -n 's/^\s*image: \${POSTGRES_IMAGE:-\(.*\)}$/\1/p' docker-compose.yml | head -n1)
NAS_IMG=$(sed -n 's/^\s*image: \(restic\/rest-server.*\)$/\1/p' office/nas/docker-compose.nas.yml | head -n1)
list() { echo "mars-paper-app:$1"; echo "mars-paper-web:$1"; echo "mars-paper-backup:$1"; echo "$PG"; }
# Образ по дайджесту (имя@sha256:…) docker save сохраняет без имени, и после загрузки Docker его по этой ссылке
# не находит (тестовая машина 16.11.2026). Поэтому такой образ сохраняется под своим тегом (часть до «@»):
# после загрузки ссылка с дайджестом находит его по тегу и совпадению дайджеста.
savenames() { local i; for i in "$@"; do if [ "${i#*@}" != "$i" ]; then docker tag "$i" "${i%%@*}"; echo "${i%%@*}"; else echo "$i"; fi; done; }
# Идентификатор образа (для сверки машины сборки и сервера).
ids() { local i; while read -r i; do printf '%s %s\n' "$(docker image inspect -f '{{.Id}}' "$i" 2>/dev/null || echo НЕТ)" "$i"; done; }

case "${1:-}" in
  save)
    TAG="${2:?Укажите тег версии}"; OUT="${3:?Укажите папку для архива}"; mkdir -p "$OUT"
    F="$OUT/mars-paper-images-$TAG.tar.gz"
    list "$TAG" | while read -r i; do docker image inspect "$i" >/dev/null 2>&1 || { echo "Нет образа $i"; exit 1; }; done
    # shellcheck disable=SC2046
    docker save $(savenames $(list "$TAG")) | gzip -6 > "$F"
    list "$TAG" | ids > "$OUT/mars-paper-images-$TAG.txt"
    (cd "$OUT" && sha256sum "$(basename "$F")" "mars-paper-images-$TAG.txt" > "mars-paper-images-$TAG.sha256")
    echo "Готово: $F ($(du -h "$F" | cut -f1)); состав — mars-paper-images-$TAG.txt, суммы — .sha256"
    ;;
  save-nas)
    OUT="${2:?Укажите папку}"; mkdir -p "$OUT"; F="$OUT/rest-server-image.tar.gz"
    docker image inspect "$NAS_IMG" >/dev/null 2>&1 || docker pull -q "$NAS_IMG" >/dev/null
    docker save "$(savenames "$NAS_IMG")" | gzip -6 > "$F"
    echo "$NAS_IMG" | ids > "$OUT/rest-server-image.txt"
    (cd "$OUT" && sha256sum rest-server-image.tar.gz rest-server-image.txt > rest-server-image.sha256)
    echo "Готово: $F"
    ;;
  load)
    A="${2:?Укажите архив}"; [ -f "$A" ] || { echo "Нет файла $A"; exit 1; }
    D=$(cd "$(dirname "$A")" && pwd); B=$(basename "$A" .tar.gz)
    [ -f "$D/$B.sha256" ] || { echo "Нет файла контрольных сумм $D/$B.sha256 — архив не проверить, остановлено"; exit 1; }
    (cd "$D" && sha256sum -c --quiet "$B.sha256") || { echo "Контрольная сумма архива НЕ совпала — архив повреждён или подменён. Остановлено"; exit 1; }
    gunzip -c "$A" | docker load -q
    # Сверка: каждый образ из списка есть и его идентификатор тот же, что на машине сборки.
    bad=0
    while read -r id name; do
      now=$(docker image inspect -f '{{.Id}}' "$name" 2>/dev/null || echo НЕТ)
      if [ "$now" = "$id" ]; then echo "ОК  $name"; else echo "НЕ СОВПАЛ  $name: $now (ожидался $id)"; bad=1; fi
    done < "$D/$B.txt"
    [ "$bad" = 0 ] || { echo "Состав образов не совпал с проверенным — остановлено"; exit 1; }
    echo "Образы загружены и совпадают с проверенными."
    ;;
  retag)
    # Выпуск без пересборки: проверенные образы тестового тега получают тег выпуска — только если всё, из чего
    # собираются образы, в двух тегах Git одинаково. Иначе образы выпуска нужно собрать и проверить заново.
    FROM="${2:?Укажите проверенный тег}"; TO="${3:?Укажите тег выпуска}"
    P=(apps packages scripts package.json package-lock.json tsconfig.base.json .dockerignore deploy/Dockerfile deploy/Caddyfile deploy/backup)
    for t in "$FROM" "$TO"; do git -C .. rev-parse -q --verify "refs/tags/$t" >/dev/null || { echo "Нет тега $t"; exit 1; }; done
    git -C .. diff --quiet "$FROM" "$TO" -- "${P[@]}" \
      || { echo "Файлы образов в $FROM и $TO различаются (git diff $FROM $TO -- ${P[*]}) — переименование запрещено"; exit 1; }
    echo "Файлы образов в $FROM и $TO одинаковы. Дерево целиком: $( [ "$(git -C .. rev-parse "$FROM^{tree}")" = "$(git -C .. rev-parse "$TO^{tree}")" ] && echo совпадает || echo 'различается (документы и сценарии)')"
    for n in app web backup; do docker image inspect "mars-paper-$n:$FROM" >/dev/null 2>&1 || { echo "Нет образа mars-paper-$n:$FROM"; exit 1; }; done
    for n in app web backup; do docker tag "mars-paper-$n:$FROM" "mars-paper-$n:$TO"; echo "ОК  mars-paper-$n:$TO = $(docker image inspect -f '{{.Id}}' "mars-paper-$n:$TO")"; done
    ;;
  check)
    TAG="${2:?Укажите тег версии}"; ok=0
    while read -r i; do docker image inspect "$i" >/dev/null 2>&1 || { echo "нет образа $i"; ok=1; }; done < <(list "$TAG")
    exit $ok
    ;;
  *) sed -n '2,14p' "$0"; exit 2;;
esac
