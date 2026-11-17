#!/usr/bin/env bash
# Смена сети сервера при перевозке (docs/30, п. 10; комплект: 3_Смена_сети_при_перевозке.md).
#
#   sudo bash scripts/change-network.sh --lan-ip <новый адрес> --allow-net <сети офиса> [--ssh-net <сети>]
#        [--nas <адрес NAS[:порт]>] [--site-address "<адрес[, имя]>"] [--endpoint <публичный адрес VPN>] [--dry-run]
#   sudo bash scripts/change-network.sh --restore <метка>      вернуть прежние сетевые настройки (после возврата netplan)
#
# Что делает: проверяет всё ДО изменений; сохраняет копии настроек; ставит правила доступа на новый адрес (раньше,
# чем программа начнёт слушать его — чтобы она ни минуты не была открыта без ограничений); меняет LAN_IP,
# SITE_ADDRESS и адрес NAS в deploy/.env; пересоздаёт web и backup; проверяет адрес, сертификат, правила и копии.
# Чего НЕ делает: не меняет сетевые настройки сервера (netplan) и роутер — это делается вручную у консоли ДО запуска;
# не удаляет прежние правила SSH — печатает команду, которую выполнить после проверки входа с нового адреса;
# не трогает базу и копии. --dry-run — только проверки и план, без изменений.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Нужны права root: sudo bash scripts/change-network.sh …"; exit 1; }
cd "$(dirname "$0")/.."
DEPLOY=$(pwd)
[ -f .env ] || { echo "Нет deploy/.env"; exit 1; }
grep -q '^COMPOSE_FILE=.*docker-compose.office.yml' .env || { echo "Сценарий только для офисного сервера (docs/30)"; exit 1; }
ACCESS=office/access/app-access.sh
BK=/etc/mars-paper/network-backups

NEW_IP=""; NETS=""; SSH_NETS=""; NAS=""; SITE=""; ENDPOINT=""; DRY=0; RESTORE=""
while [ $# -gt 0 ]; do case "$1" in
  --lan-ip) NEW_IP="${2:?}"; shift 2;;
  --allow-net) NETS="${2:?}"; shift 2;;
  --ssh-net) SSH_NETS="${2:?}"; shift 2;;
  --nas) NAS="${2:?}"; shift 2;;
  --site-address) SITE="${2:?}"; shift 2;;
  --endpoint) ENDPOINT="${2:?}"; shift 2;;
  --dry-run) DRY=1; shift;;
  --restore) RESTORE="${2:?}"; shift 2;;
  *) echo "Неизвестный параметр: $1"; exit 1;;
esac; done

val() { sed -n "s/^$1=//p" "${2:-.env}" | tail -n1; }
# Запись в файл без смены владельца и прав (deploy/.env принадлежит администратору, права 600).
put() { local f=$1 k=$2 v=$3 t; t=$(mktemp); awk -v k="$k" -v v="$v" 'BEGIN{d=0} index($0, k"=")==1 {print k"="v; d=1; next} {print} END{if(!d) print k"="v}' "$f" > "$t"; cat "$t" > "$f"; rm -f "$t"; }
dc() { docker compose "$@"; }
# Корневой сертификат офиса — прямо из тома caddy_data: после переезда веб-служба обычно остановлена (прежнего адреса нет).
root_crt() { docker run --rm -v mars-paper_caddy_data:/d:ro --entrypoint cat "mars-paper-web:$(val APP_VERSION)" /d/caddy/pki/authorities/local/root.crt 2>/dev/null; }

# Проверки после смены адреса (и после --restore): $1 — адрес, на котором программа должна работать, $2 — прежний.
bad=0
ok() { echo "   ОК  $1"; }; no() { echo "   !!! $1"; bad=1; }
checks() {
  local IP=$1 PREV=$2 CAF code END CA_AFTER
  for i in $(seq 1 30); do dc exec -T app wget -qO- http://127.0.0.1:3000/api/health 2>/dev/null | grep -q '"ok":true' && break; sleep 2; done
  CAF=$(mktemp); root_crt > "$CAF" || true
  CA_AFTER=$(openssl x509 -in "$CAF" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 || true)
  code=000; for i in $(seq 1 30); do code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' --cacert "$CAF" "https://$IP/api/health" || true); [ "$code" = 200 ] && break; sleep 2; done
  [ "$code" = 200 ] && ok "программа отвечает на https://$IP (сертификат проверен корнем сервера)" || no "https://$IP отвечает кодом $code"
  END=$(echo | openssl s_client -connect "$IP:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2 || true)
  [ -n "$END" ] && ok "сертификат на $IP действует до $END" || no "сертификат на $IP не получен"
  [ -n "$CA_BEFORE" ] && [ "$CA_AFTER" = "$CA_BEFORE" ] && ok "корневой сертификат прежний" || no "корневой сертификат изменился или не прочитан ($CA_AFTER)"
  rm -f "$CAF"
  if [ "$PREV" != "$IP" ]; then
    ss -ltnH "( sport = :443 )" | grep -q "$PREV:443" && no "порт 443 всё ещё слушается на адресе $PREV" || ok "на адресе $PREV программа не слушается"
  fi
  iptables -S MARS-SERVER | grep -q -- "--ctorigdst $IP" && ok "правила доступа — на адресе $IP ($(iptables -S MARS-APP | grep -c -- '-s .* -j RETURN') сетей)" || no "правил доступа на $IP нет"
  iptables -S DOCKER-USER | grep -q -- '-j MARS-SERVER' && ok "переход DOCKER-USER → MARS-SERVER на месте" || no "нет перехода DOCKER-USER → MARS-SERVER"
  if dc exec -T backup backup.sh now >/dev/null 2>&1; then ok "копия записана в хранилище ($(val RESTIC_REPOSITORY | sed -E 's#^rest:https?://([^/@]*@)?([^/]+).*#\2#'))"; else no "копия в хранилище не записалась (docker compose logs backup)"; fi
  if bash office/nas/check-append-only.sh >/dev/null 2>&1; then ok "NAS по-прежнему не даёт серверу удалять копии"; else no "проверка «только добавление» не прошла (bash office/nas/check-append-only.sh)"; fi
}

# ---------- Восстановление сохранённых настроек ----------
# Возвращаются только сетевые настройки: LAN_IP, SITE_ADDRESS, адрес хранилища в deploy/.env, правила доступа и
# настройки VPN. Остальное в deploy/.env (версия, пароли) не меняется. Сначала у консоли — прежний netplan.
if [ -n "$RESTORE" ]; then
  D="$BK/$RESTORE"; [ -f "$D/deploy.env" ] || { echo "Нет сохранённых настроек $D"; ls "$BK" 2>/dev/null; exit 1; }
  CUR_IP=$(val LAN_IP); OLD_IP=$(val LAN_IP "$D/deploy.env")
  if ! ip -4 -o addr show | grep -q " ${OLD_IP}/"; then
    echo "ОСТАНОВЛЕНО: адреса $OLD_IP на сервере нет — сначала верните сетевые настройки сервера (netplan) у консоли."
    echo "Ничего не изменено. Затем снова: sudo bash scripts/change-network.sh --restore $RESTORE"; exit 1
  fi
  CA_BEFORE=$(root_crt | openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 || true)
  echo "== Возвращаю настройки от $RESTORE: $CUR_IP → $OLD_IP, правила доступа$( [ -f "$D/mars.env" ] && echo ', VPN')"
  for k in LAN_IP SITE_ADDRESS RESTIC_REPOSITORY; do put .env "$k" "$(val "$k" "$D/deploy.env")"; done
  [ -f "$D/access.env" ] && cp -p "$D/access.env" /etc/mars-paper/access.env
  [ -f "$D/mars.env" ] && cp -p "$D/mars.env" /etc/wireguard/mars.env
  bash "$ACCESS" | sed 's/^/   /'
  dc up -d web backup 2>&1 | grep -vE '^\s*$' | tail -n 4 | sed 's/^/   /'
  echo "== Проверка"
  checks "$OLD_IP" "$CUR_IP"
  if [ "$bad" = 0 ]; then echo "== Прежние настройки возвращены: работает $OLD_IP. Правила SSH, добавленные при смене сети, не удалялись (ufw status numbered)."
  else echo "== ЕСТЬ ОШИБКИ (см. «!!!»)."; exit 1; fi
  exit 0
fi

# ---------- Проверки до изменений ----------
OLD_IP=$(val LAN_IP); OLD_SITE=$(val SITE_ADDRESS); OLD_REPO=$(val RESTIC_REPOSITORY)
[ -n "$NEW_IP" ] && [ -n "$NETS" ] || { echo "Укажите --lan-ip и --allow-net (см. начало сценария)"; exit 1; }
[[ "$NEW_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || { echo "Неверный --lan-ip: $NEW_IP"; exit 1; }
SSH_NETS="${SSH_NETS:-$NETS}"
fail() { echo "ОСТАНОВЛЕНО: $1"; echo "Ничего не изменено."; exit 1; }
echo "== Проверки (ничего не меняется)"
ip -4 -o addr show | grep -q " ${NEW_IP}/" || fail "адреса $NEW_IP нет на сервере. Сначала сетевые настройки сервера (netplan) у консоли, docs/30 п. 10"
echo "   адрес $NEW_IP есть на сервере ($(ip -4 -o addr show | awk -v ip="$NEW_IP" 'index($4, ip"/")==1 {print $2; exit}'))"

# Новые значения.
if [ -z "$SITE" ]; then SITE=$(printf '%s' "$OLD_SITE" | sed "s/\b${OLD_IP//./\\.}\b/${NEW_IP}/g"); fi
NEW_REPO="$OLD_REPO"
if [ -n "$NAS" ]; then
  [[ "$NAS" =~ ^[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || fail "неверный --nas: $NAS (адрес или адрес:порт)"
  case "$OLD_REPO" in rest:http://*|rest:https://*) ;; *) fail "RESTIC_REPOSITORY не на NAS (rest:) — адрес NAS не заменить";; esac
  OLD_HP=$(printf '%s' "$OLD_REPO" | sed -E 's#^rest:https?://([^/@]*@)?([^/]+).*#\2#')
  case "$NAS" in *:*) NEW_HP="$NAS";; *) NEW_HP="$NAS${OLD_HP#"${OLD_HP%%:*}"}";; esac
  NEW_REPO=$(printf '%s' "$OLD_REPO" | sed -E "s#^(rest:https?://([^/@]*@)?)[^/]+#\1${NEW_HP}#")
fi
TMPENV=$(mktemp); chmod 600 "$TMPENV"; trap 'rm -f "$TMPENV"' EXIT
cat .env > "$TMPENV"; put "$TMPENV" LAN_IP "$NEW_IP"; put "$TMPENV" SITE_ADDRESS "$SITE"; put "$TMPENV" RESTIC_REPOSITORY "$NEW_REPO"

MARS_ENV_FILE="$TMPENV" bash "$ACCESS" --allow-net "$NETS" --ssh-net "$SSH_NETS" --check | sed 's/^/   /' \
  || fail "параметры доступа не прошли проверку (см. выше)"
MARS_ENV_FILE="$TMPENV" bash scripts/check-backup-store.sh | sed 's/^/   /' \
  || fail "хранилище копий по новому адресу не готово. На NAS: его новый адрес и разрешение для сервера (restrict-port.sh --allow $NEW_IP)"
if [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ]; then echo "   время синхронизировано: $(date '+%F %T %z')"
else echo "   ВНИМАНИЕ: время НЕ синхронизировано (сейчас на сервере $(date '+%F %T %z')). Сверьте с часами; от времени зависят сертификат и копии"; fi
VPN_ENV=/etc/wireguard/mars.env
CA_BEFORE=$(root_crt | openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 || true)
[ -n "$CA_BEFORE" ] || fail "корневой сертификат офиса не прочитан из тома caddy_data"

echo "== План"
echo "   LAN_IP:            $OLD_IP → $NEW_IP"
echo "   SITE_ADDRESS:      $OLD_SITE → $SITE"
echo "   хранилище копий:   $(printf '%s' "$OLD_REPO" | sed -E 's#(://)[^/@]*@#\1#') → $(printf '%s' "$NEW_REPO" | sed -E 's#(://)[^/@]*@#\1#')"
echo "   доступ к программе: $NETS (SSH: $SSH_NETS; VPN — как было: $(val VPN /etc/mars-paper/access.env 2>/dev/null || echo 0))"
[ -f "$VPN_ENV" ] && echo "   VPN: LAN_IP → $NEW_IP$( [ -n "$ENDPOINT" ] && echo ", ENDPOINT → $ENDPOINT"); доступы сотрудников выдать заново"
echo "   пересоздаются службы web и backup; база и копии не меняются"
echo "   корневой сертификат: прежний ($CA_BEFORE) — на устройства заново ставить не нужно"
if [ "$DRY" = 1 ]; then echo "== Пробный режим: изменений нет."; exit 0; fi

# ---------- Изменения ----------
STAMP=$(date +%Y%m%d-%H%M%S); D="$BK/$STAMP"; mkdir -p "$D"; chmod 700 "$BK" "$D"
cp -p .env "$D/deploy.env"; [ -f /etc/mars-paper/access.env ] && cp -p /etc/mars-paper/access.env "$D/access.env"
[ -f "$VPN_ENV" ] && cp -p "$VPN_ENV" "$D/mars.env"
echo "== Настройки сохранены: $D"
restore_hint() {
  echo "!!! Ошибка на шаге: $1"
  echo "!!! Вход по SSH сохранён: прежние правила SSH не удалялись, новые сети ($SSH_NETS) добавлены, если дошло до шага 1."
  echo "!!! Вернуть прежние настройки: sudo bash scripts/change-network.sh --restore $STAMP"
  echo "!!! Если SSH недоступен — у консоли сервера: cd $DEPLOY && sudo bash scripts/change-network.sh --restore $STAMP"
}
trap 'restore_hint "${STEP:-?}"; rm -f "$TMPENV"' ERR
STEP="1/4 правила доступа на новый адрес"; echo "== $STEP"
MARS_ENV_FILE="$TMPENV" bash "$ACCESS" --allow-net "$NETS" --ssh-net "$SSH_NETS" | sed 's/^/   /'
[ "${PIPESTATUS[0]}" = 0 ] || false
STEP="2/4 настройки программы"; echo "== $STEP"
cat "$TMPENV" > .env
if [ -f "$VPN_ENV" ]; then put "$VPN_ENV" LAN_IP "$NEW_IP"; [ -z "$ENDPOINT" ] || put "$VPN_ENV" ENDPOINT "$ENDPOINT"; fi
STEP="3/4 перезапуск web и backup"; echo "== $STEP"
dc up -d web backup 2>&1 | grep -vE '^\s*$' | tail -n 4 | sed 's/^/   /'
STEP="4/4 проверка"; echo "== $STEP"
trap - ERR
checks "$NEW_IP" "$OLD_IP"
echo "== Дальше вручную"
echo "   1) войти в программу с устройства в новой сети: https://$NEW_IP (и проверить вход по SSH с нового адреса);"
echo "   2) после этого удалить прежние правила SSH (ufw status numbered; удалять по номеру, сверху вниз):"
ufw status numbered | grep -E '22(/tcp)? ' | grep -vE "$(echo "$SSH_NETS" | sed 's/,/|/g; s/\./\\./g')" | sed 's/^/      /' || true
[ -f "$VPN_ENV" ] && echo "   3) VPN: выдать доступы сотрудникам заново (office/vpn/list-peers.sh; revoke-peer.sh и add-peer.sh)."
if [ "$bad" = 0 ]; then echo "== Смена сети выполнена. Сохранённые прежние настройки: $D"
else echo "== ЕСТЬ ОШИБКИ (см. «!!!»). Вернуть прежние настройки: sudo bash scripts/change-network.sh --restore $STAMP"; exit 1; fi
