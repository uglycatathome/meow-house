import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 这两条路径都按「本模块所在位置」推，所以 src（tsx 直跑）与 dist（发布产物）
 * 都成立：`dist/main.js` 的上一级就是包根，模板在包根的 `templates/`。
 */
function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

/** 版本只有一个来源：自己的 `package.json`。硬编码会在发版时漂。 */
export function readVersion(): string {
  try {
    const raw = readFileSync(path.join(packageRoot(), 'package.json'), 'utf8');
    return (JSON.parse(raw) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 随包发的模板目录。`meow new` 全靠它，不能依赖仓库还在。 */
export function templatesDir(): string {
  return path.join(packageRoot(), 'templates');
}
