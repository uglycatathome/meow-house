#!/usr/bin/env tsx
/**
 * 从 `action.md` / `agent.md` 派生 `plugin.json`（18 个动作 + 6 只猫）。
 *
 * 为什么是派生而不是手写：清单里的 `id` / `name` / `entry` / `permissions` / `breed`
 * 全都已经写在定义文件里了。二十几份手写的清单，改定义时漏改是迟早的事，
 * 而清单恰恰是「安装时给用户看的授权清单」——它说谎比没有更糟。
 *
 * 分工（P2 定）：
 * - `plugin.json` = **打包与授权**：身份（id/kind/apiVersion/version/name/breed）+ 入口 +
 *   能力声明。安装器、`plugins.lock.json`、第三方分发只认这份。
 * - `action.md` / `agent.md` = **运行行为**：room / params / io / ai / triggers / script…
 *   内核解析动作与猫仍然只读它们，所以 P2 没有改动运行时的解析路径。
 *
 * 用法：
 *   npx tsx scripts/plugin-manifests.ts          # 写盘
 *   npx tsx scripts/plugin-manifests.ts --check  # 只校验，有差异就非零退出（CI / 测试用）
 */
import { access, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { actionSchema, agentSchema } from '../packages/core/src/agents/schema.ts';
import { PLUGIN_API_VERSION, type PluginCopy } from '../packages/sdk/src/index.ts';
import type { ActionMeta, AgentMetaV3 } from '../packages/core/src/agents/types.ts';
import { readMd } from '../packages/core/src/lib/mdFile.ts';
import { validateManifest, type PluginManifest } from '../packages/sdk/src/manifest.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** P2 起插件是平铺的：动作与猫住在同一个父目录，靠清单的 kind 区分。 */
export const PLUGINS_DIR = path.join(repoRoot, 'plugins', 'builtin');
/** 内置插件版本：跟着内核走 0.x，等 P6 的 npm 发布流程再拆包各自发版。 */
export const BUILTIN_VERSION = '0.1.0';

/**
 * 中文品种 → slug。`breed` 是 agent 的唯一键，**必须稳定**：
 * 它进清单、进 lock、进第三方安装器的冲突检查，改一次等于换一只猫。
 *
 * 只认这六个。新品种没登记就报错——「顺手加一个」会让第三方永远拿不到这个 slug。
 */
export const BREED_SLUGS: Record<string, string> = {
  狸花: 'tabby',
  英短: 'british-shorthair',
  暹罗: 'siamese',
  布偶: 'ragdoll',
  缅因: 'maine-coon',
  伯曼: 'birman',
};

/** 一个插件目录里所有会进产物的源码，用来判断「它到底会不会联网 / 调模型」。 */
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
 * 动作的能力声明：全部从 `action.md` 的 io 与源码事实推出，不做玄学。
 *
 * 三条口径：
 * 1. `io.read` / `io.write` 一项一条，**模板（`{{channelPrefix}}-invest`）原样保留**——
 *    它确实是这个动作的影响范围，P3 做权限闸门时才按参数展开。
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

  // Outbox 三档分开声明：入队（写队列）、读队列、真发出去。
  // 只看 `ctx.outbox` 会把「能排队」和「能替用户发信」混成一件事。
  if (/ctx\.outbox\.(enqueue|enqueueOrReplace)\s*\(/.test(sourceText)) permissions.push('outbox:write');
  // pending 查队列也要走 outbox:read；漏了它 deliver-outbox 会在发信前被 403 拦死。
  if (/ctx\.outbox\.(get|pending)\s*\(/.test(sourceText)) permissions.push('outbox:read');
  if (/ctx\.outbox\.deliver\s*\(/.test(sourceText)) permissions.push('outbox:deliver');

  return [...new Set(permissions)];
}

/** 动作清单 = 定义 + 目录里的源码事实。纯函数，测试直接拿它和磁盘上的清单对比。 */
export function actionManifestFor(meta: ActionMeta, sourceText: string): PluginManifest {
  const entry = meta.script ?? meta.prompt;
  if (!entry) throw new Error(`action ${meta.id} 既没有 script 也没有 prompt`);
  return {
    id: meta.id,
    kind: 'action',
    apiVersion: PLUGIN_API_VERSION,
    version: BUILTIN_VERSION,
    name: meta.name,
    ...(meta.description ? { description: meta.description } : {}),
    permissions: permissionsFor(meta, sourceText),
    entry,
  };
}

/**
 * 猫的清单：品种 + io + 「它组合起来的动作能做什么」。
 *
 * 权限为什么要把子动作的并进来：这只猫跑起来就会替这些动作申请同样的能力。
 * 只写自己的 io 会漏掉 `ai:call` 与 `net:`，安装时看到的授权清单就成了半张。
 *
 * 触发器不进清单：`triggers` 是复数（记者猫三个 cron，邮差一个固定 cron 都没有，
 * 全靠配置驱动的动态班次），单个 `cron` 字段表达不了。以 `agent.md` 为准。
 */
export function agentManifestFor(
  meta: AgentMetaV3,
  actionPermissions: Map<string, string[]>,
): PluginManifest {
  const breed = BREED_SLUGS[meta.cat.breed];
  if (!breed) {
    throw new Error(
      `agent ${meta.id} 的品种「${meta.cat.breed}」没有登记 slug（见 scripts/plugin-manifests.ts 的 BREED_SLUGS）`,
    );
  }
  const permissions: string[] = [];
  for (const channel of meta.io.read) permissions.push(`data:read:${channel}`);
  for (const channel of meta.io.write) permissions.push(`data:write:${channel}`);
  for (const instance of meta.actions) {
    const used = actionPermissions.get(instance.id);
    if (!used) throw new Error(`agent ${meta.id} 引用了不存在的 action ${instance.id}`);
    permissions.push(...used);
  }
  const copy: PluginCopy | undefined = meta.copy;
  return {
    id: meta.id,
    kind: 'agent',
    apiVersion: PLUGIN_API_VERSION,
    version: BUILTIN_VERSION,
    name: meta.cat.name,
    description: `${meta.cat.role} · ${meta.cat.breed}`,
    breed,
    permissions: [...new Set(permissions)],
    entry: 'agent.md',
    ...(copy ? { copy } : {}),
  };
}

export interface PluginManifestEntry {
  dir: string;
  manifest: PluginManifest;
  /** `action.md` / `agent.md` 里的 id，用来交叉校验 */
  declaredId: string;
}

export interface CollectedManifests {
  actions: PluginManifestEntry[];
  agents: PluginManifestEntry[];
}

/** 扫一遍插件目录，把每份清单算出来（不写盘）。 */
export async function collectManifests(
  pluginsDir: string = PLUGINS_DIR,
): Promise<CollectedManifests> {
  const entries = (await readdir(pluginsDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => (a.name < b.name ? -1 : 1));

  const actions: PluginManifestEntry[] = [];
  const actionPermissions = new Map<string, string[]>();
  const agentDirs: Array<{ dir: string; name: string }> = [];

  for (const entry of entries) {
    const dir = path.join(pluginsDir, entry.name);
    const hasAction = await exists(path.join(dir, 'action.md'));
    const hasAgent = await exists(path.join(dir, 'agent.md'));
    if (hasAction && hasAgent) {
      throw new Error(`plugins/builtin/${entry.name} 同时有 action.md 与 agent.md`);
    }
    if (hasAgent) {
      agentDirs.push({ dir, name: entry.name });
      continue;
    }
    if (!hasAction) {
      throw new Error(`plugins/builtin/${entry.name} 既不是动作也不是猫（缺 action.md / agent.md）`);
    }

    const meta = actionSchema.parse((await readMd(path.join(dir, 'action.md'))).data) as ActionMeta;
    if (meta.id !== entry.name) {
      throw new Error(`plugins/builtin/${entry.name} 的 action.md 里 id 是 ${meta.id}，与目录名不一致`);
    }
    const manifest = actionManifestFor(meta, await sourceTextOf(dir));
    assertValid(entry.name, manifest);
    // 入口文件必须真在：清单说 entry=main.ts 而文件被删，装上去就是运行时才炸
    await access(path.join(dir, manifest.entry!));
    actions.push({ dir, manifest, declaredId: meta.id });
    actionPermissions.set(meta.id, manifest.permissions);
  }

  const agents: PluginManifestEntry[] = [];
  for (const { dir, name } of agentDirs) {
    const meta = agentSchema.parse((await readMd(path.join(dir, 'agent.md'))).data) as AgentMetaV3;
    if (meta.id !== name) {
      throw new Error(`plugins/builtin/${name} 的 agent.md 里 id 是 ${meta.id}，与目录名不一致`);
    }
    const manifest = agentManifestFor(meta, actionPermissions);
    assertValid(name, manifest);
    await access(path.join(dir, manifest.entry!));
    agents.push({ dir, manifest, declaredId: meta.id });
  }

  return { actions, agents };
}

function assertValid(name: string, manifest: PluginManifest): void {
  const checked = validateManifest(manifest);
  if (checked.ok) return;
  const detail = checked.issues.map((issue) => `${issue.field}: ${issue.message}`).join('; ');
  throw new Error(`plugins/builtin/${name} 生成的清单不合法: ${detail}`);
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** 按固定键序落盘，避免每次生成都产生无关 diff。 */
export function renderManifest(manifest: PluginManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

async function main(): Promise<void> {
  const check = process.argv.includes('--check');
  const collected = await collectManifests();
  const all = [...collected.actions, ...collected.agents];
  const stale: string[] = [];

  for (const item of all) {
    const file = path.join(item.dir, 'plugin.json');
    const body = renderManifest(item.manifest);
    const current = (await exists(file)) ? await readFile(file, 'utf8') : '';
    if (current === body) continue;
    stale.push(path.relative(repoRoot, file));
    if (!check) await writeFile(file, body, 'utf8');
  }

  if (check && stale.length > 0) {
    console.error('这些 plugin.json 与定义文件已不一致（跑 `npm run manifests` 重新生成）：');
    for (const file of stale) console.error(`  - ${file}`);
    process.exit(1);
  }

  const mode = check ? '校验通过' : stale.length > 0 ? `已更新 ${stale.length} 份` : '无需更新';
  console.log(
    `清单 ${all.length} 份（动作 ${collected.actions.length} / 猫 ${collected.agents.length}），${mode}`,
  );
  for (const item of all) {
    const extra = item.manifest.breed ? `  breed=${item.manifest.breed}` : '';
    console.log(`  ${item.manifest.id}  ${item.manifest.permissions.length} 项权限${extra}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
