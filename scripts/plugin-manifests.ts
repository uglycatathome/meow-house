#!/usr/bin/env tsx
/**
 * 从 `action.md` 派生 `plugin.json`。
 *
 * 为什么是派生而不是手写：清单里的 `id` / `name` / `entry` / `permissions` 全都已经
 * 写在 `action.md` 里了。18 份手写的清单，改 action 时漏改清单是迟早的事，
 * 而清单恰恰是「安装时给用户看的授权清单」——它说谎比没有更糟。
 *
 * 分工（P2 定）：
 * - `plugin.json` = **打包与授权**：身份（id/kind/apiVersion/version/name）+ 入口 +
 *   能力声明。安装器、`plugins.lock.json`、第三方分发只认这份。
 * - `action.md` = **运行行为**：room / params / io / ai / onError / script / prompt。
 *   内核解析动作仍然只读它，所以 P2 没有改动运行时的解析路径。
 *
 * 用法：
 *   npx tsx scripts/plugin-manifests.ts          # 写盘
 *   npx tsx scripts/plugin-manifests.ts --check  # 只校验，有差异就非零退出（CI / 测试用）
 */
import { access, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { actionSchema } from '../packages/core/src/agents/schema.ts';
import type { ActionMeta } from '../packages/core/src/agents/types.ts';
import { readMd } from '../packages/core/src/lib/mdFile.ts';
import { validateManifest, type PluginManifest } from '../packages/sdk/src/manifest.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ACTIONS_DIR = path.join(repoRoot, 'actions');
/** 内置动作的版本：跟着内核走 0.x，等 P6 的 npm 发布流程再拆包各自发版。 */
export const BUILTIN_VERSION = '0.1.0';

/** 一个动作目录里所有会进产物的源码，用来判断「它到底会不会联网 / 调模型」。 */
async function sourceTextOf(dir: string): Promise<string> {
  let names: string[] = [];
  try {
    names = await readdir(dir);
  } catch {
    return '';
  }
  const texts: string[] = [];
  for (const name of names.sort()) {
    if (!/\.(ts|mts|js|mjs)$/.test(name)) continue;
    try {
      texts.push(await readFile(path.join(dir, name), 'utf8'));
    } catch {
      // 读不到就当没有：下面的判定只会少声明权限，不会多声明
    }
  }
  return texts.join('\n');
}

/**
 * 能力声明：全部从 `action.md` 的 io 与源码事实推出，不做玄学。
 *
 * 三条口径：
 * 1. `io.read` / `io.write` 一项一条，**模板（`{{channelPrefix}}-invest`）原样保留**——
 *    它确实是这个动作的影响力范围，P3 做权限闸门时才按参数展开。
 * 2. `ai:call` 看三处任一：`action.md` 声明了 ai、源码里出现 `callAI`、
 *    或者它只有 prompt（提示词动作由 SDK 代调模型）。漏声明的后果是 P3 把真在调
 *    模型的插件拦掉，所以宁可看源码也不能只看 `ai` 字段。
 * 3. `net:` 只给真的有 `fetch(` 的动作。目前只有 rss-fetch（web_list/jsonapi 要抓任意
 *    配置里的地址），所以给 `net:http://` + `net:https://` 两个前缀，而不是编一个
 *    具体域名——源地址在 config 里，清单写不死。
 */
export function permissionsFor(meta: ActionMeta, sourceText: string): string[] {
  const permissions: string[] = [];
  for (const channel of meta.io.read) permissions.push(`data:read:${channel}`);
  for (const channel of meta.io.write) permissions.push(`data:write:${channel}`);

  const usesAi = meta.ai !== null || meta.script === null || /\bcallAI\s*\(/.test(sourceText);
  if (usesAi) permissions.push('ai:call');

  if (/\bfetch\s*\(/.test(sourceText)) permissions.push('net:http://', 'net:https://');

  return [...new Set(permissions)];
}

/** 清单 = 动作定义 + 目录里的源码事实。纯函数，测试里直接拿它和磁盘上的清单对比。 */
export function manifestFor(meta: ActionMeta, sourceText: string): PluginManifest {
  const entry = meta.script ?? meta.prompt;
  if (!entry) throw new Error(`action ${meta.id} 既没有 script 也没有 prompt`);
  return {
    id: meta.id,
    kind: 'action',
    apiVersion: 1,
    version: BUILTIN_VERSION,
    name: meta.name,
    ...(meta.description ? { description: meta.description } : {}),
    permissions: permissionsFor(meta, sourceText),
    entry,
  };
}

export interface ActionManifest {
  dir: string;
  meta: ActionMeta;
  manifest: PluginManifest;
}

/** 扫一遍 `actions/`，把每个目录的清单都算出来（不写盘）。 */
export async function collectManifests(
  actionsDir: string = ACTIONS_DIR,
): Promise<ActionManifest[]> {
  const entries = await readdir(actionsDir, { withFileTypes: true });
  const out: ActionManifest[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(actionsDir, entry.name);
    const meta = actionSchema.parse((await readMd(path.join(dir, 'action.md'))).data) as ActionMeta;
    if (meta.id !== entry.name) {
      throw new Error(`actions/${entry.name} 的 action.md 里 id 是 ${meta.id}，与目录名不一致`);
    }
    const manifest = manifestFor(meta, await sourceTextOf(dir));
    const checked = validateManifest(manifest);
    if (!checked.ok) {
      throw new Error(
        `actions/${entry.name} 生成的清单不合法: ${checked.issues.map((i) => `${i.field}: ${i.message}`).join('; ')}`,
      );
    }
    // 入口文件必须真在：清单说 entry=main.ts 而文件被删，装上去就是运行时才炸
    await access(path.join(dir, manifest.entry!));
    out.push({ dir, meta, manifest });
  }
  return out;
}

/** 按固定键序落盘，避免每次生成都产生无关 diff。 */
export function renderManifest(manifest: PluginManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

async function main(): Promise<void> {
  const check = process.argv.includes('--check');
  const collected = await collectManifests();
  const stale: string[] = [];

  for (const item of collected) {
    const file = path.join(item.dir, 'plugin.json');
    const body = renderManifest(item.manifest);
    let current = '';
    try {
      current = await readFile(file, 'utf8');
    } catch {
      current = '';
    }
    if (current === body) continue;
    stale.push(path.relative(repoRoot, file));
    if (!check) await writeFile(file, body, 'utf8');
  }

  if (check && stale.length > 0) {
    console.error('这些 plugin.json 与 action.md 已不一致（跑 `npx tsx scripts/plugin-manifests.ts` 重新生成）：');
    for (const file of stale) console.error(`  - ${file}`);
    process.exit(1);
  }

  const mode = check ? '校验通过' : stale.length > 0 ? `已更新 ${stale.length} 份` : '无需更新';
  console.log(`动作清单 ${collected.length} 份，${mode}`);
  for (const item of collected) {
    console.log(`  ${item.manifest.id}  ${item.manifest.permissions.length} 项权限  → ${item.manifest.entry}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
