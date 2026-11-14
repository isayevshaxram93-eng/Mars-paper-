#!/bin/sh
# Первый запуск пустой базы (выполняется PostgreSQL только один раз, когда том pgdata пуст):
# роль программы без прав суперпользователя — владелец своей базы; CREATEDB нужен только для проверки
# восстановления копии во временную базу (экран «Копии», docs/28). Существующие данные не затрагиваются.
set -eu
: "${APP_DB:?}" "${APP_USER:?}" "${APP_PASSWORD:?}"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v app_db="$APP_DB" -v app_user="$APP_USER" -v app_password="$APP_PASSWORD" <<'SQL'
CREATE ROLE :"app_user" LOGIN CREATEDB PASSWORD :'app_password';
CREATE DATABASE :"app_db" OWNER :"app_user" ENCODING 'UTF8' TEMPLATE template0;
REVOKE ALL ON DATABASE :"app_db" FROM PUBLIC;
\connect :"app_db"
ALTER SCHEMA public OWNER TO :"app_user";
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SQL
