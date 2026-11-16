# deploy/ — рабочее размещение Mars Paper

**Выбран офисный сервер** ([docs/30](../docs/30_Офисный_сервер.md), предварительный план): bash scripts/gen-env.sh --office, затем те же команды ниже. VPN: deploy/office/vpn, ИБП: deploy/office/ups, хранилище копий на NAS (append-only, доступ только с сервера — restrict-port.sh) и проверка: deploy/office/nas, IPv6 по умолчанию отключается (office/vpn/ipv6.sh), доступ к программе — обязательный отдельный шаг, только доверенные сети офиса, VPN добавляется отдельно (office/access/app-access.sh; гостевой Wi-Fi — отдельная изолированная сеть, docs/30, п. 4), сертификат на устройства: bash scripts/export-ca.sh. Облачный вариант (docs/28) сохранён.

Подробно: [docs/28](../docs/28_Облачное_размещение.md) (схема, копии, обновление, откат) и [docs/29](../docs/29_Инструкция_владельца_сервер.md) (для владельца).

Сервер: Ubuntu 24.04, Docker Engine + Compose, открыты только 22 (SSH по ключу), 80 и 443.

```bash
cd deploy
bash scripts/gen-env.sh                      # deploy/.env со случайными паролями (не в Git)
nano .env                                    # SITE_ADDRESS, ACME_EMAIL, RESTIC_REPOSITORY, S3_*
bash scripts/first-run.sh --login owner --name "ФИО владельца"
bash scripts/status.sh                       # службы, ответ программы, копии
bash scripts/update.sh v1.1.0                # обновление: копия → сборка → миграции → перезапуск → проверка
bash scripts/rollback.sh                     # откат (без новых миграций)
bash scripts/restore-to-new-db.sh latest     # копия из хранилища → новая отдельная база
docker compose exec backup backup.sh now     # копия в хранилище вручную
docker compose exec backup verify.sh         # проверка восстановления вручную
```

Не делать: `docker compose down -v` (удаляет тома с базой и копиями), открывать порт 5432, копировать `.env` в мессенджеры.
