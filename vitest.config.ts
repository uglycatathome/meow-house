import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (pkg: string): string =>
  fileURLToPath(new URL(`./packages/${pkg}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    // 包清单里的 `exports` 指向 dist（发布用），测试跑的是源码。
    // 这里把包名钉到 src：否则没构建就跑测试时会解析到不存在的 dist。
    alias: {
      '@meow-house/sdk': src('sdk'),
      '@meow-house/core': src('core'),
      '@meow-house/testkit': src('testkit'),
      '@meow-house/cli': src('cli'),
    },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    // 统一清理用例建的临时目录（助手不删，谁建谁登记）。
    setupFiles: ['tests/core/setup.ts'],
    environment: 'node',
    // 迁移期标准：先让核心链路 e2e 绿，再逐模块把老仓单测搬过来。
    // 搬移过程中允许暂时没有用例。
    passWithNoTests: true,
  },
});
