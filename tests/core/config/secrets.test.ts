import { describe, expect, it } from 'vitest';
import {
  decryptSecret,
  encryptSecret,
  maskSecret,
} from '../../../packages/core/src/config/secrets.ts';

describe('secrets', () => {
  it('可以往返解密，密文里不出现明文', () => {
    const enc = encryptSecret('sk-1234567890abcdef', 'master-secret');
    expect(enc.startsWith('v1:')).toBe(true);
    expect(enc).not.toContain('sk-1234567890abcdef');
    expect(decryptSecret(enc, 'master-secret')).toBe('sk-1234567890abcdef');
  });

  it('同一明文两次加密结果不同（IV 随机）', () => {
    const a = encryptSecret('same', 'master-secret');
    const b = encryptSecret('same', 'master-secret');
    expect(a).not.toBe(b);
    expect(decryptSecret(a, 'master-secret')).toBe(decryptSecret(b, 'master-secret'));
  });

  it('错误主密钥解密失败，且提示可行动', () => {
    const enc = encryptSecret('hello', 'right-key');
    expect(() => decryptSecret(enc, 'wrong-key')).toThrow(/MEOW_SECRET/);
  });

  it('不认识的格式与截断密文都被拒', () => {
    expect(() => decryptSecret('v2:abcd', 'k')).toThrow('不支持的密文格式');
    expect(() => decryptSecret('v1:AAAA', 'k')).toThrow('密文长度不合法');
  });

  it('掩码只保留前 3 位与尾部 4 位，短串整体打码', () => {
    expect(maskSecret('sk-1234567890abcdef')).toBe('sk-****cdef');
    expect(maskSecret('short')).toBe('***');
  });
});
