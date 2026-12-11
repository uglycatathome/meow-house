import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { validateManifest, type PluginManifest } from './manifest.js';

/**
 * 插件目录 → 清单。**内核侧与安装器（CLI）共用的唯一读法**。
 *
 * 放在 SDK 而不是内核，是因为 `meow plugin add` 必须在没有内核、没有房根的机器上
 * 也能判断「这个包能不能装」；两边各写一份解析，迟早出现「安装器放行、内核拒绝」。
 *
 * 三个刻意的取舍：
 * 1. **没有 `plugin.json` 不算错**（`manifest: null`）。老格式目录（`actions/<id>`、
 *    测试里临时造的猫）要先能跑；要不要强制由加载器决定（`requireManifest`）。
 * 2. **有清单但 `kind` 不对 = 不是我的事，静默跳过**。`plugins/` 是平铺的：动作和猫
 *    住在同一个父目录，动作加载器不该因为碰到 `kind: agent` 就报错。
 * 3. **清单不合法 = 报错，不降级**。清单是身份与授权的来源，读不懂它就不能假装没看见。
 */
export interface PluginManifestRead {
  manifest: PluginManifest | null;
  /** 读到了但校验不过时的原因；没有清单时为 undefined */
  error?: string;
}

export async function readManifestFile(dir: string): Promise<PluginManifestRead> {
  let raw: string;
  try {
    raw = await readFile(path.join(dir, 'plugin.json'), 'utf8');
  } catch {
    return { manifest: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { manifest: null, error: `plugin.json 不是合法 JSON: ${String(error)}` };
  }

  const checked = validateManifest(parsed);
  if (!checked.ok) {
    const detail = checked.issues.map((issue) => `${issue.field}: ${issue.message}`).join('；');
    return { manifest: null, error: `plugin.json 不合法：${detail}` };
  }
  return { manifest: checked.manifest };
}
