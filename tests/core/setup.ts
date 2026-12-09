import { afterAll } from 'vitest';
import { cleanupTempDirs } from './helpers.ts';

// 每个测试文件跑完删掉自己建的临时目录（vitest 默认按文件隔离模块，登记表不会串）。
afterAll(cleanupTempDirs);
