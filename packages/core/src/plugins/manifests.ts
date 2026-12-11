import { access, readdir } from 'node:fs/promises';
import path from 'node:path';
import { readManifestFile, type PluginManifest, type PluginKind } from '@meow-house/sdk';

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
  // 实现在 SDK：安装器（`meow plugin add`）要在没有内核的机器上做同一个判断，
  // 两边各写一份解析迟早出现「安装器放行、内核拒绝」。
  return readManifestFile(dir);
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
 * 跨扫描根的 id 重复（P9）。
 *
 * 内置/外挂分开之后，同一 id 出现两次只有两种来路：房主把内置目录整个挂上来了
 * （P5 的老用法，现已退役），或者第三方包撞了官方 id。两种都不该猜——
 * 猜「后扫到的赢」就是让第三方包悄悄顶掉内置猫：首页上还是同名猫，行为换了个人写的。
 * 所以这里只把事实指出来（带每个根的完整路径），由装配层拒绝装载。
 *
 * 比较的是**目录名**：`agent.md` / `action.md` 的 id 必须等于目录名（加载器会查），
 * 所以目录名就是这里的身份键。
 */
export async function findCrossRootDuplicates(
  dirs: string[],
): Promise<Array<{ id: string; paths: string[] }>> {
  const seen = new Map<string, string[]>();
  for (const root of dirs) {
    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const list = seen.get(entry.name) ?? [];
      list.push(path.join(root, entry.name));
      seen.set(entry.name, list);
    }
  }
  return [...seen.entries()]
    .filter(([, paths]) => paths.length > 1)
    .map(([id, paths]) => ({ id, paths }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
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
