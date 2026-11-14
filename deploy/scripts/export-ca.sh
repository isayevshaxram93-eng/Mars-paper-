#!/usr/bin/env bash
# Офисный сервер (docs/30): корневой сертификат собственного центра Caddy → deploy/mars-paper-office-ca.crt.
# Этот файл (открытый, не секрет) устанавливается на компьютеры и телефоны сотрудников один раз — тогда браузер
# доверяет адресу программы. Закрытый ключ центра остаётся в томе caddy_data и наружу не выдаётся.
set -euo pipefail
cd "$(dirname "$0")/.."
docker compose cp web:/data/caddy/pki/authorities/local/root.crt ./mars-paper-office-ca.crt
openssl x509 -in mars-paper-office-ca.crt -noout -subject -enddate -fingerprint -sha256
echo "Готово: deploy/mars-paper-office-ca.crt — установка на устройства: docs/30, «Сертификат на устройства»."
