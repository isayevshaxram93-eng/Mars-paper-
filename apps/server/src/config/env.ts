import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

/**
 * Настройки сервера. Значения берутся из файла .env в корне проекта
 * (создаётся командой `npm run setup`) или из переменных окружения сервера.
 * Ошибка в настройках останавливает запуск сразу, а не во время работы.
 */
function findRootEnv(): string | undefined {
  // Работает и из исходников (src/config), и из сборки (dist/config).
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    const candidate = resolve(dir, '.env');
    if (existsSync(candidate) && existsSync(resolve(dir, 'package.json')) && existsSync(resolve(dir, 'apps'))) {
      return candidate;
    }
    dir = resolve(dir, '..');
  }
  return undefined;
}

const rootEnv = findRootEnv();
if (rootEnv) loadDotenv({ path: rootEnv, quiet: true });

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url(),
  TEST_DATABASE_URL: z.string().url().optional(),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

  // --- Вход и сеансы (Шаг 2) ---
  /** Cookie только по HTTPS. В разработке на 127.0.0.1 выключено, при размещении на сервере — включить. */
  COOKIE_SECURE: z.stringbool().default(false),
  /** Сеанс заканчивается после стольких часов без работы. */
  SESSION_IDLE_HOURS: z.coerce.number().min(0.01).max(72).default(12),
  /** И в любом случае не дольше стольких дней — потом вход заново. */
  SESSION_MAX_DAYS: z.coerce.number().min(0.01).max(90).default(7),
  /** Неудачных попыток подряд до временной блокировки входа в учётную запись. */
  AUTH_MAX_FAILED: z.coerce.number().int().min(3).max(20).default(5),
  /** На сколько минут закрывается вход после превышения попыток. */
  AUTH_LOCK_MINUTES: z.coerce.number().min(1).max(1440).default(15),
  /** Неудачных попыток с одного адреса за AUTH_LOCK_MINUTES до отказа всем входам с него. */
  AUTH_MAX_FAILED_PER_IP: z.coerce.number().int().min(10).max(1000).default(50),
  /** Стоимость шифрования пароля scrypt: 2^N. 16 — около 64 МБ памяти и 0,1–0,3 с на вход. */
  PASSWORD_SCRYPT_LOG_N: z.coerce.number().int().min(10).max(20).default(16),
  /** За прокси (Caddy) адрес клиента берётся из X-Forwarded-For. В разработке — нет. */
  TRUST_PROXY: z.stringbool().default(false),

  // --- Документы и копии (Шаг 9) ---
  /** Браузер для печати PDF (Edge или Chrome). Пусто — ищется сам в обычных папках Windows. */
  PDF_BROWSER: z.string().optional(),
  /**
   * В контейнере (deploy/) Chromium без отдельного пространства пользователей не запускает свою «песочницу»:
   * true — печать без неё (--no-sandbox). Печатаются только страницы, созданные программой.
   */
  PDF_NO_SANDBOX: z.stringbool().default(false),
  /** Папка резервных копий (относительно корня проекта или полный путь). */
  BACKUP_DIR: z.string().default('.data/backups'),
  /** Автоматическая копия каждые столько часов (№40); 0 — выключено (тесты). */
  BACKUP_EVERY_HOURS: z.coerce.number().min(0).max(168).default(6),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Неверные настройки сервера (.env): ${problems}. Запустите «npm run setup».`);
  }
  return parsed.data;
}
