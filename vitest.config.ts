import { defineConfig } from 'vitest/config';

export default defineConfig({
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
