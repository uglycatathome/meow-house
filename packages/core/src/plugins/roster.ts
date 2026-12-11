import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { agentSchema } from '../agents/schema.js';
import type { AgentMetaV3 } from '../agents/types.js';
import { readMd } from '../lib/mdFile.js';
import { readPluginManifest } from './manifests.js';

/**
 * 名册派生（DEV-PLAN §3.6 第 1 条）：把已安装插件里的猫导出成**静态**名册。
 *
 * 3D 首页访客零 `/api` 请求是硬规则（HTML 才能整页缓存），所以名册不能运行时拉，
 * 但插件能加猫之后，名册也不能再靠人手抄。分工按「机器能不能知道」切：
 *
 * | 字段 | 来源 | 为什么 |
 * | --- | --- | --- |
 * | `id` / `name` / `role` / `breed` / `breedSlug` | `agent.md` + `plugin.json` | 定义文件里就有 |
 * | `tint` | `cat.palette.coat` | 立绘主色，插件自己写的 |
 * | `portrait` / `anchor` / `actions` / `schedule` | 派生 | 立绘按 id 命名；动作与班次照抄 |
 * | `room` / `greeting` / `intro` | **人写**（`web/cat-copy.js`） | 站在哪个房间、说什么话，机器猜不出来 |
 *
 * 派生对象同时被渲染成 `web/roster.json`（给 `/api/roster` 与排障）与
 * `web/roster.js`（给 3D 首页同步 import）。两份由同一份数据渲染、由
 * `npm run roster:check` 逐字比对——手改任何一份都会红。
 */

export interface RosterCopyEntry {
  /** 3D 场景房间代号：L 客厅 / K 厨房 / D 餐厅 / S 书房 / G 阳光房 / H 门厅 */
  room: string;
  greeting: string;
  intro: string;
}

/** 人工文案表：只放「机器不知道」的那几项，按 agent id 索引。 */
export type RosterCopy = Record<string, RosterCopyEntry>;

export interface RosterCat {
  id: string;
  name: string;
  role: string;
  /** 中文品种（展示用） */
  breed: string;
  /** 清单里的品种 slug（协议层身份）。没有清单的老目录为 null。 */
  breedSlug: string | null;
  room: string;
  tint: string;
  portrait: string;
  greeting: string;
  intro: string;
  actions: string[];
  schedule: string[];
}

export interface Roster {
  schema: 1;
  apiVersion: number;
  cats: RosterCat[];
}

function scheduleOf(agent: AgentMetaV3): string[] {
  const out: string[] = [];
  for (const trigger of agent.triggers) {
    if (trigger.cron) out.push(`cron:${trigger.cron}`);
    if (trigger.event) out.push(`event:${trigger.event}`);
    if (trigger.manual) out.push('manual');
  }
  return out;
}

/**
 * 扫插件目录，派生出名册。
 *
 * 只认 `kind: agent` 的插件；动作插件跳过。**缺文案就报错，不静默降级**——
 * 一只猫没有台词，首页上就是一个不说话的空壳，这种"能跑但看着像坏了"的状态
 * 比构建失败更难查。所以新增一只猫必须同时在 `web/cat-copy.js` 里补一句。
 */
export async function buildRoster(pluginsDir: string, copy: RosterCopy): Promise<Roster> {
  const entries = await readdir(pluginsDir, { withFileTypes: true }).catch(() => {
    throw new Error(`插件目录不存在：${pluginsDir}`);
  });

  const cats: RosterCat[] = [];
  const seen = new Set<string>();

  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(pluginsDir, entry.name);
    const read = await readPluginManifest(dir);
    if (read.error) throw new Error(`${entry.name}: ${read.error}`);
    // 没有清单的老目录按「有 agent.md 就是猫」处理：派生不该要求比加载器更严
    if (read.manifest && read.manifest.kind !== 'agent') continue;
    if (!existsSync(path.join(dir, 'agent.md'))) {
      if (read.manifest?.kind === 'agent') {
        throw new Error(`${entry.name}: 清单说是 agent，但没有 agent.md`);
      }
      continue;
    }
    let agent: AgentMetaV3;
    try {
      agent = agentSchema.parse((await readMd(path.join(dir, 'agent.md'))).data) as AgentMetaV3;
    } catch (error) {
      // 解析失败不能当成「不是猫」跳过：那会让名册少一只猫而没有任何人知道
      throw new Error(`${entry.name}: agent.md 解析失败：${(error as Error).message}`);
    }
    if (agent.id !== entry.name) {
      throw new Error(`${entry.name}: agent.md 里的 id 是 ${agent.id}，与目录名不一致`);
    }
    const copyEntry = copy[agent.id];
    if (!copyEntry) {
      throw new Error(
        `插件 ${agent.id} 是一只猫，但 web/cat-copy.js 里没有它的台词（room/greeting/intro）。` +
          '新增猫时一起补上，否则首页会出现一只不说话的空壳。',
      );
    }
    seen.add(agent.id);
    cats.push({
      id: agent.id,
      name: agent.cat.name,
      role: agent.cat.role,
      breed: agent.cat.breed,
      breedSlug: read.manifest?.breed ?? null,
      room: copyEntry.room,
      tint: agent.cat.palette.coat,
      portrait: agent.id,
      greeting: copyEntry.greeting,
      intro: copyEntry.intro,
      actions: agent.actions.map((instance) => instance.id),
      schedule: scheduleOf(agent),
    });
  }

  // 文案表里多出来的 id = 插件被删/改名之后没清掉的人工内容。
  // 留着它不会报错，但下次加猫时没人知道这一条是死的——所以这里直接点破。
  const orphans = Object.keys(copy).filter((id) => !seen.has(id));
  if (orphans.length > 0) {
    throw new Error(`web/cat-copy.js 里有已不存在的猫：${orphans.join(', ')}（插件删了就把台词一起删）`);
  }

  return { schema: 1, apiVersion: 1, cats };
}

/** `web/roster.json`：给 `/api/roster` 与排障用，纯数据。 */
export function renderRosterJson(roster: Roster): string {
  return `${JSON.stringify(roster, null, 2)}\n`;
}

/**
 * `web/roster.js`：给 3D 首页**同步** import。
 *
 * 为什么不是让浏览器 import 那个 json：`import ... with { type: 'json' }` 要较新的浏览器，
 * 而首页是整页缓存的门面，不能为了省一个文件把老浏览器挡在外面。
 * 两个文件都由同一个派生结果渲染，门禁逐字比对，不存在「改了一边忘了另一边」。
 */
export function renderRosterModule(roster: Roster): string {
  const cats = JSON.stringify(roster.cats, null, 2);
  return [
    '// 生成物，别手改：`npm run roster` 写入，`npm run roster:check` 校验。',
    '// 派生自 plugins/builtin 下各 agent.md + plugin.json，人写的只有 room/greeting/intro，',
    '// 那三项在 web/cat-copy.js 里。派生逻辑见 packages/core/src/plugins/roster.ts。',
    '',
    `export const CAT_ROSTER = ${cats};`,
    '',
    '/** 没接实时状态时用的兜底立绘：文件缺失也不至于让对话卡开天窗。 */',
    "export const FALLBACK_PORTRAIT = 'postcat';",
    '',
    'const BY_ID = new Map(CAT_ROSTER.map((cat) => [cat.id, cat]));',
    '',
    '/** 按 agent id 取名册条目；未知 agent 返回 undefined，由调用方退回后端给的 name/role。 */',
    'export function profileFor(id) {',
    '  return BY_ID.get(String(id));',
    '}',
    '',
  ].join('\n');
}
