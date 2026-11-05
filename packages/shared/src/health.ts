/** Ответ сервера на проверку состояния (GET /api/health). */
export interface HealthReport {
  status: 'ok' | 'degraded';
  version: string;
  time: string;
  database: {
    ok: boolean;
    serverVersion?: string;
    migrationsApplied?: number;
    latencyMs?: number;
    error?: string;
  };
}
