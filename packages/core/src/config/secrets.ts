import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * `*_enc` 字段的加解密。
 *
 * 为什么密钥派生常量写的是 `mimi-house`：这两个字符串是**格式的一部分**，不是品牌名。
 * 改掉它们，所有已有 `config/` 里的密文都会解不开。新仓要与老仓共用配置时
 * （只读挂载验证、蓝绿切换）必须保持逐字节一致，所以这里刻意留旧值。
 */
const VERSION = 'v1';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const HKDF_SALT = 'mimi-house';
const HKDF_INFO = 'config-secrets';

function deriveKey(master: string): Buffer {
  const derived = hkdfSync(
    'sha256',
    Buffer.from(master, 'utf8'),
    Buffer.from(HKDF_SALT, 'utf8'),
    Buffer.from(HKDF_INFO, 'utf8'),
    32,
  );
  return Buffer.from(derived);
}

export function encryptSecret(plain: string, master: string): string {
  const key = deriveKey(master);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VERSION}:${Buffer.concat([iv, tag, ciphertext]).toString('base64')}`;
}

export function decryptSecret(payload: string, master: string): string {
  const [version, encoded] = payload.split(':');
  if (version !== VERSION || !encoded) {
    throw new Error('不支持的密文格式（可能是未替换的占位符，或来自旧版本）');
  }

  const buf = Buffer.from(encoded, 'base64');
  if (buf.length <= IV_LENGTH + TAG_LENGTH) throw new Error('密文长度不合法');

  const iv = buf.subarray(0, IV_LENGTH);
  const tag = buf.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
  const ciphertext = buf.subarray(IV_LENGTH + TAG_LENGTH);
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(master), iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // 认证失败 = 主密钥不对（或密文被改过）。原始错误信息对用户没有意义，换成能行动的提示。
    throw new Error('密文解密失败：MEOW_SECRET 与写入时不一致，请重新录入该项密钥');
  }
}

/** 掩码只保留前 3 位与后 4 位，用于列表展示。 */
export function maskSecret(plain: string): string {
  if (plain.length <= 7) return '***';
  return `${plain.slice(0, 3)}****${plain.slice(-4)}`;
}
