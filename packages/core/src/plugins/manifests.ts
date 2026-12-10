import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  validateManifest,
  type PluginKind,
  type PluginManifest,
} from '../../../sdk/src/manifest.js';

/**
 * 插件目录 → 清单。内核侧唯一的读法。
 *
 * 三个刻意的取舍：
 * 1. **没有 `plugin.json` 不算错**（`manifest: null`）。老格式目录（`actions/<id>`、
 *    测试里临时造的猫）要先能跑；要不要强制由加载器决定（`requireManifest`）。
 * 2. **有清单但 `kind` 不对 = 不是我的事，静默跳过**。P2 起 `plugins/builtin` 是
 *    平铺的：动作和猫住在同一个父目录，动作加载器不该因为碰到 `kind: agent` 就报错。
 * 3. **清单不合法 = 报错，不降级**。清单是身份与授权的来源，读不懂它就不能假装没看见。
 */
export interface PluginManifestRead {
  manifest: PluginManifest | null;
  /** 读到了但校验不过时的原因；没有清单时为 undefined */
  error?: string;
}

export async function readPluginManifest(dir: string): Promise<PluginManifestRead> {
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

/** 目录里有没有本类插件的定义文件（`action.md` / `agent.md`）。 */
export async function hasDefinition(dir: string, kind: PluginKind): Promise<boolean> {
  try {
    await access(path.join(dir, kind === 'agent' ? 'agent.md' : 'action.md'));
    return true;
  } catch {
    return false;
  }
}

/**
 * 加载器共用的「这个目录该不该我管」判断。
 *
 * 返回 `{ skip: true }` 表示不是本类插件（有清单声明了别的 kind，或目录里放的是
 * 另一种定义）；抛错表示这里确实该有清单却没有、或清单坏了。
 *
 * **没清单时也要看定义文件**：P2 起动作与猫平铺在 `plugins/builtin`，若只按
 * 「有没有 plugin.json」判断，动作目录会被名册当成「缺 agent.md 的坏猫」记一笔错。
 */
export function classifyDir(
  id: string,
  read: PluginManifestRead,
  kind: PluginKind,
  opts: { requireManifest: boolean; hasDefinition: boolean },
): { skip: boolean } {
  if (read.error) throw new Error(read.error);
  if (read.manifest) {
    if (read.manifest.id !== id) {
      throw new Error(`plugin.json 的 id 是 ${read.manifest.id}，与目录名不一致`);
    }
    return { skip: read.manifest.kind !== kind };
  }
  if (!opts.hasDefinition) {
    // 既没清单、也没本类定义：不是给我的（或是个空壳目录），安静跳过
    return { skip: true };
  }
  if (opts.requireManifest) throw new Error('缺 plugin.json（P2 起每个内置插件都必须有）');
  return { skip: false };
}
