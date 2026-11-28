#!/bin/sh
# Выбор копии в хранилище и проверка часов (docs/31, Д16). Снимки не изменяются и не удаляются.
#   snapshots.sh list [--tag T] [--last N]   — снимки: номер записи, дата, источник, отметки
#   snapshots.sh pick <latest|ID> [--tag T]  — id выбранного снимка; если «последний» неоднозначен — объяснение, код 3
#   snapshots.sh fetch <latest|ID> <папка> [--tag T] [--file ИМЯ]
#                                            — скачать снимок, выбрать файл .dump, показать дату, источник и базу;
#                                              путь к файлу — в <папка>/SELECTED; при неоднозначности — код 3
#   snapshots.sh clock [--no-repo]           — сверка часов сервера с хранилищем (заголовок Date) и поиск снимков
#                                              «из будущего»; результат — в /state/clock.txt; код 1 — проблема
#   snapshots.sh nextseq                     — следующий номер записи (тег seq-N у каждого нового снимка)
#
# Почему: restic выбирает «последний» снимок по времени, записанному часами сервера. Если часы спешили, снимок
# «из будущего» остаётся «последним» и после исправления часов — восстановление взяло бы старые данные.
# Поэтому у каждого снимка есть номер записи (seq-N, растёт всегда), и выбор «последнего» проверяется:
#   - есть снимки с датой позже текущего времени сервера (больше CLOCK_TOLERANCE_S) — неоднозначно;
#   - самый поздний по дате снимок — не последний по номеру записи — неоднозначно (часы переводились назад);
#   - часы сервера расходятся с часами хранилища больше CLOCK_TOLERANCE_S — неоднозначно («сейчас» неизвестно);
#   - наибольший номер записи — у нескольких снимков — неоднозначно (записи шли одновременно или в хранилище
#     пишут два сервера). Номер — «наибольший в хранилище + 1», без счётчика на сервере: перезапуск и
#     восстановление сервера с тем же хранилищем продолжают нумерацию; одновременные записи на одном сервере
#     идут по очереди (блокировка в backup.sh).
# В этих случаях выбор не делается: нужно указать id снимка (список — snapshots.sh list).
set -eu
TOL=${CLOCK_TOLERANCE_S:-300}
STATE=/state
restic() { timeout "${RESTIC_LIST_TIMEOUT_S:-120}" /usr/bin/restic "$@"; }
die() { echo "ОШИБКА: $*" >&2; exit 1; }

# Снимки службы копий одной строкой каждый: epoch<TAB>seq|-<TAB>id<TAB>short<TAB>источник<TAB>время<TAB>отметки
# (отметки: clock-suspect — снимок сделан, когда часы расходились с хранилищем), по возрастанию времени.
rows() { # $1 — тег или пусто
  j=$(restic snapshots --json --host mars-paper ${1:+--tag "$1"} 2>/dev/null) || return 1
  echo "$j" | jq -r '
    def epoch: (capture("^(?<d>[0-9-]{10}T[0-9:]{8})(\\.[0-9]+)?(?<z>Z|[+-][0-9]{2}:[0-9]{2})$")) as $c
      | ($c.d + "Z" | fromdateiso8601)
        - (if $c.z == "Z" then 0 else ((($c.z[1:3] | tonumber) * 3600 + ($c.z[4:6] | tonumber) * 60)
           * (if $c.z[0:1] == "-" then -1 else 1 end)) end);
    .[] | (.tags // []) as $t
    | [ (.time | epoch),
        ([$t[] | select(startswith("seq-")) | .[4:] | tonumber] | max // "-"),
        .id, .short_id,
        (if ($t | index("direct")) then "direct" elif ($t | index("app")) then "app"
         elif ($t | index("append-only-test")) then "test" else "other" end),
        (.time[0:19] | sub("T"; " ")),
        (if ($t | index("clock-suspect")) then "clock-suspect" else "" end) ]
    | @tsv' | sort -n
}

# Сверка часов с хранилищем: печатает расхождение (с, хранилище минус сервер) или пусто, если проверить нельзя.
nas_skew() {
  u=${RESTIC_REPOSITORY#rest:}; u=${u#s3:}
  case "$u" in http://*|https://*) ;; *) return 0;; esac
  u=$(echo "$u" | sed 's|//[^@/]*@|//|')   # без учётных данных: заголовок Date приходит и с ответом 401
  d=$(curl -sS -I -m 10 "$u" 2>/dev/null | tr -d '\r' | sed -n 's/^[Dd]ate: //p' | tail -n1)
  [ -n "$d" ] || return 0
  r=$(TZ=UTC date -D '%a, %d %b %Y %H:%M:%S GMT' -d "$d" +%s 2>/dev/null) || return 0
  echo $(( r - $(date +%s) ))
}

# Проверки выбора «последнего». Печатает причины (по одной в строке); пусто — выбор однозначен.
problems() { # $1 — файл rows
  now=$(date +%s)
  s=$(nas_skew)
  if [ -n "$s" ] && { [ "$s" -gt "$TOL" ] || [ "$s" -lt "-$TOL" ]; }; then
    echo "часы сервера расходятся с часами хранилища на $s с (допуск $TOL с): текущее время сервера неверно"
  fi
  n=$(awk -F'\t' -v t=$(( now + TOL )) '$1 > t' "$1" | wc -l)
  [ "$n" -gt 0 ] && echo "снимков с датой позже текущего времени сервера: $n (часы спешили, когда их делали, или отстают сейчас)"
  bt=$(tail -n1 "$1" | cut -f3)
  bs=$(awk -F'\t' '$2 != "-" { if ($2 + 0 >= m) { m = $2 + 0; id = $3 } } END { print id }' "$1")
  if [ -n "$bs" ] && [ "$bt" != "$bs" ]; then
    echo "самый поздний по дате снимок $(tail -n1 "$1" | cut -f4) записан раньше снимка $(grep -F "$bs" "$1" | cut -f4) (часы переводились назад)"
  fi
  dm=$(awk -F'\t' '$2 != "-" { c[$2 + 0]++; if ($2 + 0 > m) m = $2 + 0 } END { if (c[m] > 1) print m " " c[m] }' "$1")
  [ -n "$dm" ] && echo "наибольший номер записи ${dm% *} — у ${dm#* } снимков (записи шли одновременно или в хранилище пишут два сервера): какой новее, неизвестно"
  return 0
}

dups() { awk -F'\t' '$2 != "-" { c[$2]++ } END { for (k in c) if (c[k] > 1) printf " %s", k; print " " }' "$1"; }

show() { # $1 — файл rows, $2 — сколько последних
  now=$(date +%s)
  # Заголовок — готовой строкой: printf в busybox считает ширину в байтах, а не в буквах.
  echo "ID        НОМЕР  ДАТА СНИМКА         ИСТОЧН. ОТМЕТКИ"
  D=$(dups "$1")
  tail -n "$2" "$1" | while IFS="$(printf '\t')" read -r ep sq id sh src tm mk; do
    m=""
    [ "$ep" -gt $(( now + TOL )) ] && m="ИЗ БУДУЩЕГО"
    [ "$mk" = clock-suspect ] && m="${m:+$m, }часы расходились"
    case "$D" in *" $sq "*) m="${m:+$m, }НОМЕР ПОВТОРЯЕТСЯ";; esac
    [ "$sq" = "-" ] && m="${m:+$m, }без номера (до rc2)"
    printf '%-9s %-6s %-19s %-7s %s\n' "$sh" "$sq" "$tm" "$src" "$m"
  done
}

explain() { # $1 — файл rows, $2 — причины
  echo "!!! Выбор «последней» копии НЕОДНОЗНАЧЕН — восстановление остановлено, ничего не изменено."
  echo "$2" | sed 's/^/!!!  - /'
  echo "!!! Снимки «из будущего» не удаляются и не меняются. Выберите снимок по номеру записи и дате:"
  show "$1" 15 | sed 's/^/     /'
  echo "!!! Самый новый по записи — с наибольшим НОМЕРОМ. Затем: bash scripts/restore-to-new-db.sh <ID>"
}

resolve() { # $1 — latest|ID, $2 — тег; печатает полный id снимка
  R=$(mktemp); rows "$2" > "$R" || { rm -f "$R"; die "хранилище не ответило за ${RESTIC_LIST_TIMEOUT_S:-120} с"; }
  if [ "$1" = latest ]; then
    [ -s "$R" ] || { rm -f "$R"; die "в хранилище нет снимков${2:+ с тегом $2}"; }
    p=$(problems "$R")
    if [ -n "$p" ]; then explain "$R" "$p" >&2; rm -f "$R"; exit 3; fi
    tail -n1 "$R" | cut -f3
  else
    id=$(awk -F'\t' -v s="$1" 'index($3, s) == 1 { print $3 }' "$R")
    rm -f "$R"
    [ -n "$id" ] || die "снимок $1 не найден (список: snapshots.sh list)"
    [ "$(echo "$id" | wc -l)" = 1 ] || die "по началу $1 найдено несколько снимков — укажите id длиннее"
    echo "$id"
    return 0
  fi
  rm -f "$R"
}

cmd=${1:-list}; [ $# -gt 0 ] && shift
TAG=""; LAST=20; FILE=""; ARGS=""
while [ $# -gt 0 ]; do
  case "$1" in
    --tag) TAG=$2; shift 2;;
    --last) LAST=$2; shift 2;;
    --file) FILE=$2; shift 2;;
    --no-repo) NOREPO=1; shift;;
    *) ARGS="$ARGS $1"; shift;;
  esac
done
# shellcheck disable=SC2086
set -- $ARGS

case "$cmd" in
  list)
    R=$(mktemp); rows "$TAG" > "$R" || { rm -f "$R"; die "хранилище не ответило"; }
    show "$R" "$LAST"; p=$(problems "$R"); rm -f "$R"
    [ -z "$p" ] || { echo "!!! «Последняя» копия неоднозначна:"; echo "$p" | sed 's/^/!!!  - /'; } ;;
  pick) resolve "${1:-latest}" "$TAG" ;;
  nextseq)
    R=$(mktemp); rows "" > "$R" || { rm -f "$R"; die "хранилище не ответило — номер записи не получен"; }
    awk -F'\t' '$2 != "-" && $2 + 0 > m { m = $2 + 0 } END { print m + 1 }' "$R"; rm -f "$R" ;;
  clock)
    s=$(nas_skew); msg=""
    if [ -z "$s" ]; then msg="часы хранилища не получены (заголовок Date)"
    elif [ "$s" -gt "$TOL" ] || [ "$s" -lt "-$TOL" ]; then msg="часы сервера расходятся с хранилищем на $s с"; fi
    if [ -z "${NOREPO:-}" ]; then
      R=$(mktemp)
      if rows "" > "$R"; then
        n=$(awk -F'\t' -v t=$(( $(date +%s) + TOL )) '$1 > t' "$R" | wc -l)
        [ "$n" -gt 0 ] && msg="${msg:+$msg; }в хранилище $n снимков «из будущего» — «последняя» копия неоднозначна, восстанавливать по id (snapshots.sh list)"
      fi
      rm -f "$R"
    fi
    mkdir -p "$STATE"
    if [ "$msg" = "часы хранилища не получены (заголовок Date)" ]; then
      echo "$(date +%Y-%m-%dT%H:%M:%S%z) НЕТ_ДАННЫХ $msg" | tee "$STATE/clock.txt"; exit 2
    elif [ -n "$msg" ]; then
      echo "$(date +%Y-%m-%dT%H:%M:%S%z) ПРОБЛЕМА $msg" | tee "$STATE/clock.txt"; exit 1
    fi
    echo "$(date +%Y-%m-%dT%H:%M:%S%z) OK расхождение с хранилищем ${s} с" | tee "$STATE/clock.txt" ;;
  fetch)
    [ $# -ge 2 ] || die "fetch <latest|ID> <папка>"
    ID=$(resolve "$1" "$TAG"); DIR=$2
    rm -rf "$DIR" && mkdir -p "$DIR"
    timeout "${RESTIC_TIMEOUT_S:-1800}" /usr/bin/restic restore "$ID" --target "$DIR" >/dev/null || die "не удалось скачать снимок $ID"
    R=$(mktemp); rows "" > "$R" || true
    ROW=$(grep -F "$ID" "$R" || true)
    case "$(dups "$R")" in *" $(echo "$ROW" | cut -f2) "*) DUPW=1;; *) DUPW="";; esac
    # Были ли за последние 7 дней копии при расходящихся часах (отметка clock-suspect, снимки «из будущего»
    # или нарушенный порядок «дата — номер записи»): тогда время файлов копий программы ненадёжно.
    SUSPECT=$(awk -F'\t' -v w=$(( $(date +%s) - 7 * 86400 )) -v t=$(( $(date +%s) + TOL )) '
      $1 > w && ($7 == "clock-suspect" || $1 > t) { n++ }
      $2 != "-" { if (seen && $2 + 0 < last && $1 > w) n++; last = $2 + 0; seen = 1 }
      END { print n + 0 }' "$R")
    rm -f "$R"
    SEP=$(echo "$ROW" | cut -f1); SRC=$(echo "$ROW" | cut -f5)
    L=$(mktemp)
    find "$DIR" -name '*.dump' | while read -r f; do echo "$(date -r "$f" +%s)	$f"; done | sort -n > "$L"
    [ -s "$L" ] || { rm -f "$L"; die "в снимке нет файла .dump"; }
    if [ -n "$FILE" ]; then
      F=$(awk -F'\t' -v n="$FILE" '{ k = $2; sub(".*/", "", k) } k == n { print $2 }' "$L")
      [ -n "$F" ] || { echo "Файлы в снимке:" >&2; sed 's|.*/||' "$L" >&2; rm -f "$L"; die "файл $FILE не найден в снимке"; }
    else
      # В снимке копий программы может быть несколько файлов. Файл, записанный позже самого снимка, сделан при
      # спешивших часах: какой из файлов новее на самом деле — неизвестно, выбирать нужно вручную.
      fut=$(awk -F'\t' -v t=$(( ${SEP:-0} + TOL )) '$1 > t' "$L" | wc -l)
      if [ -n "$SEP" ] && [ "$fut" -gt 0 ]; then
        echo "!!! В снимке $(echo "$ROW" | cut -f4) файлов с временем позже самого снимка: $fut (часы спешили) — выбор файла неоднозначен." >&2
        echo "!!! Файлы (время записи по часам сервера):" >&2
        while IFS="$(printf '\t')" read -r e f; do echo "     $(date -d "@$e" '+%F %T')  $(basename "$f")" >&2; done < "$L"
        echo "!!! Укажите файл: bash scripts/restore-to-new-db.sh $(echo "$ROW" | cut -f4) --file <имя>" >&2
        rm -f "$L"; rm -rf "$DIR"; exit 3
      fi
      # Файл, записанный при спешивших часах, после того как реальное время догонит его дату, уже не выглядит
      # «из будущего», но остаётся «самым новым» по времени записи. Поэтому после сбоя часов (за 7 дней)
      # файл в снимке копий программы выбирается только вручную. Независимые копии (direct) — один файл в снимке.
      if [ "$SRC" = app ] && [ "$SUSPECT" -gt 0 ] && [ "$(wc -l < "$L")" -gt 1 ]; then
        echo "!!! За последние 7 дней были копии при неверных часах сервера — в снимке копий программы время файлов" >&2
        echo "!!! ненадёжно, самый новый файл автоматически не выбирается. Файлы (время записи по часам сервера):" >&2
        while IFS="$(printf '\t')" read -r e f; do echo "     $(date -d "@$e" '+%F %T')  $(basename "$f")" >&2; done < "$L"
        echo "!!! Укажите файл (--file <имя>) или восстановите независимую копию: bash scripts/restore-to-new-db.sh latest" >&2
        rm -f "$L"; rm -rf "$DIR"; exit 3
      fi
      F=$(tail -n1 "$L" | cut -f2)
    fi
    rm -f "$L"
    if [ -f "$F.sha256" ]; then
      (cd "$(dirname "$F")" && sha256sum -c "$(basename "$F").sha256" >/dev/null) || die "контрольная сумма $(basename "$F") не совпала"
      SUM="совпала"
    else SUM="нет файла суммы"; fi
    H=$(pg_restore --list "$F" 2>/dev/null | head -n 20)
    DBN=$(echo "$H" | sed -n 's/^;[[:space:]]*dbname: //p')
    case "$SRC" in direct) SRCT="независимая копия базы (direct, служба копий)";; app) SRCT="копия программы (app, экран «Копии»)";; *) SRCT="$SRC";; esac
    echo "== Выбранная копия"
    echo "   снимок:        $(echo "$ROW" | cut -f4), номер записи $(echo "$ROW" | cut -f2), дата снимка $(echo "$ROW" | cut -f6)$( [ "$(echo "$ROW" | cut -f7)" = clock-suspect ] && echo ' — ЧАСЫ РАСХОДИЛИСЬ при создании')"
    echo "   источник:      $SRCT"
    echo "   файл:          $(basename "$F"), $(du -h "$F" | cut -f1), записан $(date -r "$F" '+%F %T'), сумма $SUM"
    # Время из заголовка pg_dump не показывается: оно записано без часового пояса того, кто делал копию
    # (у программы — UTC, у службы копий — TZ), и читается неверно. Время — по записи файла и снимка.
    echo "   база:          ${DBN:-неизвестно}"
    [ -n "$SEP" ] && [ "$SEP" -gt $(( $(date +%s) + TOL )) ] && echo "   !!! снимок датирован позже текущего времени сервера (сделан при спешивших часах)"
    [ -n "$DUPW" ] && echo "   !!! номер записи этого снимка повторяется у другого снимка (snapshots.sh list) — сверьте дату и источник"
    echo "$F" > "$DIR/SELECTED" ;;
  *) echo "команды: list | pick | fetch | clock | nextseq"; exit 2 ;;
esac
