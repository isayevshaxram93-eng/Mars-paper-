import type { HealthReport } from '@mars/shared';

/** Запрос состояния сервера и базы. 503 — сервер жив, но база не отвечает. */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthReport> {
  const res = await fetch('/api/health', { signal, headers: { Accept: 'application/json' } });
  if (res.ok || res.status === 503) return (await res.json()) as HealthReport;
  throw new Error(`HTTP ${res.status}`);
}
