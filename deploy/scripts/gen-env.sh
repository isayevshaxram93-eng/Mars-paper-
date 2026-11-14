#!/usr/bin/env bash
# Создаёт deploy/.env со случайными паролями (только на сервере, один раз).
#   bash scripts/gen-env.sh           — облачный вариант (.env.example, docs/28)
#   bash scripts/gen-env.sh --office  — офисный сервер (.env.office.example, docs/30)
# Существующий файл не перезаписывается. Пароли на экран не выводятся.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -e .env ]; then echo "deploy/.env уже есть — не перезаписываю."; exit 1; fi
umask 077
gen() { openssl rand -hex 24; }
SRC=.env.example; [ "${1:-}" = "--office" ] && SRC=.env.office.example
sed -e "s/^DB_APP_PASSWORD=__generate__/DB_APP_PASSWORD=$(gen)/" \
    -e "s/^PG_SUPERUSER_PASSWORD=__generate__/PG_SUPERUSER_PASSWORD=$(gen)/" \
    -e "s/^RESTIC_PASSWORD=__generate__/RESTIC_PASSWORD=$(gen)/" \
    "$SRC" > .env
chmod 600 .env
echo "Создан deploy/.env из $SRC (права 600). Заполните адреса и хранилище копий (RESTIC_REPOSITORY и, для облака, S3_*)."
echo "Пароль шифрования копий (RESTIC_PASSWORD) перепишите владельцу в надёжное место вне сервера: без него копии не восстановить."
