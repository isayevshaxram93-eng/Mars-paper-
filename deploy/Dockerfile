# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# Рабочая сборка Mars Paper (docs/28). Контекст сборки — корень репозитория:
#   docker compose -f deploy/docker-compose.yml build
# Цели: app — сервер программы (Node.js, без сервера разработки), web — Caddy с собранным интерфейсом и HTTPS.

# Основа закреплена по дайджесту — именно та, из которой собрана и проверена версия-кандидат (стенд, 14.11.2026):
#   node:24-alpine   → Node.js 24.22.3, Alpine 3.24.4;  caddy:2-alpine → Caddy 2.11.9.
# Тег в строке — только для чтения: Docker берёт образ по дайджесту. Порядок обновления основы — docs/30, п. 9.
# Пакеты Alpine (chromium, postgresql17-client) по дайджесту не закрепляются: при новой сборке они могут быть новее.
# Поэтому проверенные образы целиком входят в комплект установки (scripts/images.sh), сборка — запасной путь.
ARG NODE_IMAGE=node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
ARG CADDY_IMAGE=caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

# ---------- Сборка: зависимости по package-lock.json, затем shared → server → web ----------
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/server apps/server
COPY apps/web apps/web
RUN npm run build -w @mars/shared \
 && npm run build -w @mars/server \
 && npm run build -w @mars/web

# ---------- Только рабочие зависимости (без инструментов сборки и тестов) ----------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev --no-audit --no-fund

# ---------- Сервер программы ----------
FROM ${NODE_IMAGE} AS app
# chromium — печать PDF (счета, накладные, отчёты); postgresql17-client — резервные копии и проверка
# восстановления из экрана «Копии» (pg_dump/pg_restore той же версии, что сервер базы);
# font-dejavu — запасной шрифт; tini — корректная остановка процесса.
RUN apk add --no-cache chromium postgresql17-client font-dejavu tini wget
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    PDF_BROWSER=/usr/bin/chromium-browser \
    PDF_NO_SANDBOX=true \
    BACKUP_DIR=/data/backups
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /src/packages/shared/package.json packages/shared/
COPY --from=build /src/packages/shared/dist packages/shared/dist
COPY --from=build /src/apps/server/package.json apps/server/
COPY --from=build /src/apps/server/dist apps/server/dist
COPY --from=build /src/apps/server/drizzle apps/server/drizzle
COPY --from=build /src/apps/web/package.json apps/web/
COPY --from=build /src/apps/web/public apps/web/public
COPY scripts scripts
RUN mkdir -p /data/backups && chown -R node:node /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health | grep -q '"ok":true' || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/server/dist/main.js"]

# ---------- Интерфейс и HTTPS ----------
FROM ${CADDY_IMAGE} AS web
COPY deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /src/apps/web/dist /srv
