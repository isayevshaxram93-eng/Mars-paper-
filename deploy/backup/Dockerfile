# Служба резервного копирования (docs/28): pg_dump той же версии, что сервер базы, и restic —
# зашифрованные копии с дедупликацией в отдельное S3-хранилище под контролем компании.
FROM postgres:17-alpine
RUN apk add --no-cache restic curl tini
COPY backup.sh verify.sh loop.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/backup.sh /usr/local/bin/verify.sh /usr/local/bin/loop.sh
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/usr/local/bin/loop.sh"]
