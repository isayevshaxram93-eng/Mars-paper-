import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // SWC сохраняет метаданные декораторов, которые нужны NestJS.
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // Пароли в тестах шифруются быстрее (2^12), чтобы тесты шли секунды; в работе 2^16.
    env: { NODE_ENV: 'test', PASSWORD_SCRYPT_LOG_N: '12', AUTH_MAX_FAILED_PER_IP: '12', BACKUP_EVERY_HOURS: '0' },
    testTimeout: 20_000,
    fileParallelism: false,
  },
});
