import { describe, expect, it } from 'vitest';
import { greet } from './main.js';

describe('greet', () => {
  it('正常名字', () => {
    expect(greet('meow-house')).toBe('你好，meow-house！');
  });

  it('空名字退回「世界」', () => {
    expect(greet('   ')).toBe('你好，世界！');
    expect(greet(undefined)).toBe('你好，世界！');
  });
});
