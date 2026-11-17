# Служба резервного копирования (docs/28): pg_dump той же версии, что сервер базы, и restic —
# зашифрованные копии с дедупликацией в отдельное S3-хранилище под контролем компании.
# Основа — тот же образ PostgreSQL, что у службы db (POSTGRES_IMAGE в docker-compose.yml): PostgreSQL 17.12.
ARG PG_IMAGE=postgres:17-alpine@sha256:d3244e8ce3f165ee3c93d9c4a4b1d0fe48b3a89e2287b717fdcbbde92d405065
FROM ${PG_IMAGE}
# restic 0.18.1 на момент проверки; версия пакета Alpine не закрепляется (см. deploy/Dockerfile).
RUN apk add --no-cache restic curl tini jq
COPY backup.sh verify.sh loop.sh preflight.sh snapshots.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/backup.sh /usr/local/bin/verify.sh /usr/local/bin/loop.sh /usr/local/bin/preflight.sh /usr/local/bin/snapshots.sh
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/usr/local/bin/loop.sh"]
