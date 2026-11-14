import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AppError } from '../common/errors';
import { APP_ENV } from '../config/config.module';
import type { Env } from '../config/env';

/** Корень проекта: работает из исходников и из сборки. */
export function projectRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (existsSync(resolve(dir, 'apps')) && existsSync(resolve(dir, 'package.json'))) return dir;
    dir = resolve(dir, '..');
  }
  return process.cwd();
}

const BROWSERS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
];

/**
 * PDF документов и отчётов (У9-1, У9-12): страница HTML печатается браузером без окна (Edge или Chrome,
 * без внешних служб и интернета). Вёрстка A4, шрифт Golos Text из дизайн-системы — из папки программы.
 */
@Injectable()
export class PdfService {
  private readonly root = projectRoot();
  private logoCache: string | null = null;

  constructor(@Inject(APP_ENV) private readonly env: Env) {}

  browser(): string | null {
    if (this.env.PDF_BROWSER && existsSync(this.env.PDF_BROWSER)) return this.env.PDF_BROWSER;
    return BROWSERS.find((b) => existsSync(b)) ?? null;
  }

  /** Логотип Mars Paper (утверждённый, apps/web/public) — для вставки в документ. */
  logo(): string {
    if (this.logoCache === null) {
      const file = join(this.root, 'apps', 'web', 'public', 'mars-paper-logo.svg');
      this.logoCache = existsSync(file) ? `data:image/svg+xml;base64,${readFileSync(file).toString('base64')}` : '';
    }
    return this.logoCache;
  }

  /** Подключение шрифта дизайн-системы к странице документа. */
  fontCss(): string {
    const dir = join(this.root, 'node_modules', '@fontsource', 'golos-text');
    return ['400', '500', '600', '700']
      .map((w) => join(dir, `${w}.css`))
      .filter((f) => existsSync(f))
      .map((f) => `<link rel="stylesheet" href="${pathToFileURL(f).href}">`)
      .join('');
  }

  async render(html: string): Promise<Buffer> {
    const exe = this.browser();
    if (!exe) throw new AppError(HttpStatus.SERVICE_UNAVAILABLE, 'PDF_UNAVAILABLE', 'Не найден браузер для печати PDF (PDF_BROWSER)');
    const dir = await mkdtemp(join(tmpdir(), 'mars-pdf-'));
    try {
      const page = join(dir, 'doc.html');
      const out = join(dir, 'doc.pdf');
      await writeFile(page, html, 'utf8');
      await new Promise<void>((ok, fail) => {
        execFile(
          exe,
          [
            '--headless=new',
            '--disable-gpu',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-extensions',
            '--allow-file-access-from-files',
            '--no-pdf-header-footer',
            ...(this.env.PDF_NO_SANDBOX ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
            `--user-data-dir=${join(dir, 'profile')}`,
            `--print-to-pdf=${out}`,
            pathToFileURL(page).href,
          ],
          { timeout: 60_000, windowsHide: true },
          (err) => (err && !existsSync(out) ? fail(err) : ok()),
        );
      });
      const pdf = await readFile(out);
      if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new Error('Браузер вернул не PDF');
      return pdf;
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(HttpStatus.SERVICE_UNAVAILABLE, 'PDF_UNAVAILABLE', `PDF не создан: ${(err as Error).message}`);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
