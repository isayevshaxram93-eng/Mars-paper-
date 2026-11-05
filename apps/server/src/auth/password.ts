import { randomBytes, randomInt, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { PASSWORD_MAX, PASSWORD_MIN } from '@mars/shared';

/**
 * Пароли хранятся только в виде стойкого отпечатка scrypt (встроен в Node.js,
 * рекомендован OWASP) со случайной «солью» для каждого пароля.
 * Формат: scrypt$<logN>$<r>$<p>$<соль base64>$<отпечаток base64>.
 * Параметры записаны в самой строке, поэтому их можно усилить позже:
 * старые пароли продолжат работать и перешифруются при следующем входе.
 */
const KEY_LEN = 64;
const R = 8;
const P = 1;

function scryptAsync(password: string, salt: Buffer, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFC'), salt, KEY_LEN, opts, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

const options = (logN: number, r: number, p: number): ScryptOptions => ({
  N: 2 ** logN,
  r,
  p,
  maxmem: 256 * 1024 * 1024,
});

export async function hashPassword(password: string, logN: number): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, options(logN, R, P));
  return `scrypt$${logN}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, logN, r, p, saltB64, keyB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(keyB64, 'base64');
  const key = await scryptAsync(password, Buffer.from(saltB64, 'base64'), options(+logN, +r, +p));
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export function needsRehash(stored: string, logN: number): boolean {
  return Number(stored.split('$')[1]) !== logN;
}

/**
 * Временный пароль, который выдаёт владелец или главный менеджер: 12 знаков
 * в трёх группах (около 60 бит случайности), без похожих знаков 0/o, 1/l/i.
 * Его удобно продиктовать. При первом входе сотрудник обязан сменить его.
 */
const TEMP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export function generateTempPassword(): string {
  const group = () => Array.from({ length: 4 }, () => TEMP_ALPHABET[randomInt(TEMP_ALPHABET.length)]).join('');
  return `${group()}-${group()}-${group()}`;
}

const COMMON = new Set([
  '12345678',
  '123456789',
  '1234567890',
  '87654321',
  'password',
  'password1',
  'qwerty123',
  'qwertyui',
  '11111111',
  '00000000',
  'parol123',
  'marspaper',
  'mars1234',
]);

/** Проверка нового пароля. Возвращает причину отказа или null. */
export function passwordProblem(password: string, login: string): string | null {
  if (password.length < PASSWORD_MIN) return 'too_short';
  if (password.length > PASSWORD_MAX) return 'too_long';
  const lower = password.toLowerCase();
  if (lower.includes(login.toLowerCase())) return 'contains_login';
  if (/^(.)\1+$/.test(password) || COMMON.has(lower)) return 'too_common';
  return null;
}
