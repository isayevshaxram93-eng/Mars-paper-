import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Общие справочники берутся прямо из исходников пакета.
    alias: { '@mars/shared': fileURLToPath(new URL('../../packages/shared/src/index.ts', import.meta.url)) },
  },
  server: {
    // По умолчанию — только этот компьютер. Для проверки с телефона в локальной сети: WEB_HOST=0.0.0.0
    // (сервер программы остаётся на 127.0.0.1 — телефон обращается к нему через /api этого интерфейса).
    host: process.env.WEB_HOST || '127.0.0.1',
    port: 5173,
    strictPort: true,
    // Запросы к /api уходят на сервер программы.
    proxy: { '/api': 'http://127.0.0.1:3000' },
  },
  preview: { host: '127.0.0.1', port: 4173, strictPort: true },
  test: { include: ['src/**/*.test.ts'] },
});
