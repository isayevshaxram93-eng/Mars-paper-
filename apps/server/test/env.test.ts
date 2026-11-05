import { describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env';

describe('настройки сервера', () => {
  it('останавливает запуск при неверном адресе базы', () => {
    expect(() => loadEnv({ DATABASE_URL: 'не-адрес' })).toThrow(/Неверные настройки/);
  });

  it('по умолчанию слушает только этот компьютер', () => {
    const env = loadEnv({ DATABASE_URL: 'postgres://u:p@localhost:5433/db' });
    expect(env.HOST).toBe('127.0.0.1');
    expect(env.PORT).toBe(3000);
  });
});
