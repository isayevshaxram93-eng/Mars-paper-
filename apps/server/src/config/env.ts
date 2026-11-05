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
