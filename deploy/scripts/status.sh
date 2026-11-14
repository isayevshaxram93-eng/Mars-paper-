#!/usr/bin/env bash
# Состояние сервера Mars Paper (docs/29): службы, ответ программы, последние копии и проверка восстановления.
set -uo pipefail
cd "$(dirname "$0")/.."
echo "== Службы"; docker compose ps --format 'table {{.Service}}\t{{.Status}}'
echo "== Программа"; docker compose exec -T app wget -qO- http://127.0.0.1:3000/api/health; echo
echo "== Версия"; grep '^APP_VERSION=' .env
echo "== Копии (последний результат каждого шага)"
docker compose exec -T backup sh -c 'for f in /state/last-*.txt; do [ -f "$f" ] && echo "$(basename "$f" .txt): $(cat "$f")"; done'
echo "== Тревога копий"
docker compose exec -T backup sh -c 'cat /state/ALERT 2>/dev/null || echo "нет"'
echo "== Снимки в хранилище (последние 5)"
docker compose exec -T backup sh -c 'timeout 60 restic snapshots --compact --latest 5 || echo "хранилище не ответило за 60 с"' 2>/dev/null | tail -n 8
echo "== Диск"; df -h / | tail -n 1
