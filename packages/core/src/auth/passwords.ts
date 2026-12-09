import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * 口令散列。格式自带参数（`scrypt$N$r$p$salt$hash`），换参数时老密码照样能验。
 * 不许改成「先加固定盐」或 md5——这些值是**用户唯一凭证**，一旦落盘就带一辈子。
 */
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 64;
const SALT_LEN = 16;

export function hashPassword(password: string): string {
  const salt = randomBytes(SALT_LEN);
  const hash = scryptSync(password, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64'), hash.toString('base64')].join('$');
}

/** 校验失败一律返回 false，不抛错、不区分「格式坏」与「密码错」，免得成了口令探测的侧信道。 */
export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

  const [, nRaw, rRaw, pRaw, saltRaw, hashRaw] = parts;
  const N = Number(nRaw);
  const r = Number(rRaw);
  const p = Number(pRaw);
  if (![N, r, p].every((value) => Number.isInteger(value) && value > 0)) return false;

  try {
    const salt = Buffer.from(saltRaw ?? '', 'base64');
    const expected = Buffer.from(hashRaw ?? '', 'base64');
    if (salt.length === 0 || expected.length === 0) return false;
    // 用期望长度反推 keylen：将来参数改了，老密码也能照验
    const actual = scryptSync(password, salt, expected.length, { N, r, p });
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function generatePassword(length = 16): string {
  return randomBytes(length).toString('base64url').slice(0, length);
}
