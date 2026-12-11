import { existsSync } from 'node:fs';
import { PLUGIN_API_VERSION } from '@meow-house/sdk';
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

/**
 * 覆盖表的一条。**每个字段都可选**——覆盖是逐字段的：只想换一句招呼语，
 * 就只写 greeting，房间与介绍仍用插件自带的。要求写全三样，等于强迫房主抄一遍插件。
 */
export interface RosterCopyEntry {
  /** 3D 场景房间代号：L 客厅 / K 厨房 / D 餐厅 / B 卧室 / H 门厅 / S 书房 / G 阳光房 */
  room?: string;
  greeting?: string;
  intro?: string;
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

export interface RosterOptions {
  /**
   * 严格模式：缺台词、缺立绘、覆盖表里留着已删的猫，都**报错**。
   * 仓库门禁（`roster:check`）用它；部署时派生名册用宽松模式——
   * 卷上只装了第三方插件、宿主仓库里那六条覆盖还在，那不该让部署失败。
   */
  strict?: boolean;
  /** 警告出口（宽松模式下缺台词/缺图、覆盖表里的死条目都从这里出去） */
  onWarn?: (message: string) => void;
  /** `web/assets/portraits` 目录；给了就顺带校验立绘图在不在 */
  portraitsDir?: string;
}

/**
 * 扫插件目录，派生出名册。
 *
 * 只认 `kind: agent` 的插件，动作插件跳过。三样内容的来源有明确优先级：
 *
 * | 字段 | 优先级 |
 * | --- | --- |
 * | 房间 / 招呼语 / 自我介绍 | `web/cat-copy.js` 覆盖 > 插件 `plugin.json` 的 `copy` > 派生默认 |
 * | 名字 / 职业 / 品种 / 主色 / 动作 / 排班 | `agent.md` + `plugin.json`（没有第二份） |
 * | 立绘 | 插件目录的 `portrait.webp`（由 `npm run roster` 复制到 `web/assets/portraits/<id>.webp`） |
 *
 * 为什么覆盖表仍然存在：房主想「让这只猫住厨房」不该要求作者改插件。
 * 覆盖是**逐字段**的：表里只写 greeting，房间与介绍仍用插件自带的。
 */
export async function buildRoster(
  pluginsDir: string | string[],
  copy: RosterCopy,
  options: RosterOptions = {},
): Promise<Roster> {
  const strict = options.strict ?? false;
  const warn = options.onWarn ?? (() => undefined);

  /** 严格模式报错、宽松模式警告：同一件事在两种场景下的处置本来就不同。 */
  const complain = (message: string): void => {
    if (strict) throw new Error(message);
    warn(message);
  };

  // 部署时可能有两个根（内置 + 外挂）：名册要把两边的猫都收进来，
  // 否则「装一只第三方猫，首页就能看见」这条承诺在分开扫描根之后就不成立了。
  const roots = Array.isArray(pluginsDir) ? pluginsDir : [pluginsDir];
  /** id → 首次出现的目录；同 id 出现两次按内核同一条规矩报错（不猜哪只赢） */
  const owner = new Map<string, string>();

  const cats: RosterCat[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => {
      throw new Error(`插件目录不存在：${root}`);
    });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dir = path.join(root, entry.name);
      const previous = owner.get(entry.name);
      if (previous) {
        throw new Error(`插件 id ${entry.name} 在两个扫描根里重复：${previous} 与 ${dir}`);
      }
      owner.set(entry.name, dir);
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
      const override = copy[agent.id];
      const own = read.manifest?.copy;
      const ownCopy = Boolean(own?.greeting ?? own?.intro);
      if (!override?.greeting && !own?.greeting) {
        complain(
          `插件 ${agent.id} 没有自带台词（plugin.json 的 copy），web/cat-copy.js 里也没覆盖。` +
            'v2 的猫请把 greeting/intro 写进 agent.md 的 copy 块；v1 的猫只能由房主在这里补一条。',
        );
      }
      if (read.manifest?.portrait) {
        const file = path.join(dir, read.manifest.portrait);
        if (!existsSync(file)) {
          complain(`插件 ${agent.id} 声明了 ${read.manifest.portrait}，但插件目录里没有这个文件`);
        }
      }
      if (options.portraitsDir) {
        const shipped = path.join(options.portraitsDir, `${agent.id}.webp`);
        if (!existsSync(shipped)) {
          complain(
            `首页缺 ${path.relative(process.cwd(), shipped)}：` +
              '插件里没给 portrait.webp，web/assets/portraits 里也没有同名图。',
          );
        }
      }
      seen.add(agent.id);
      cats.push({
        id: agent.id,
        name: agent.cat.name,
        role: agent.cat.role,
        breed: agent.cat.breed,
        breedSlug: read.manifest?.breed ?? null,
        room: override?.room ?? own?.room ?? 'L',
        tint: agent.cat.palette.coat,
        portrait: agent.id,
        greeting: override?.greeting ?? own?.greeting ?? `${agent.cat.name}正忙着，晚点再来。`,
        intro: override?.intro ?? own?.intro ?? `${agent.cat.role}。`,
        actions: agent.actions.map((instance) => instance.id),
        schedule: scheduleOf(agent),
      });
    }
  }

  // 覆盖表里多出来的 id = 插件被删/改名之后没清掉的内容。
  // 留着它不影响首页，但下次加猫时没人知道这一条是死的——仓库里要清掉，部署时只警告。
  const orphans = Object.keys(copy).filter((id) => !seen.has(id));
  if (orphans.length > 0) {
    complain(`web/cat-copy.js 里有已不存在的猫：${orphans.join(', ')}（插件删了就把覆盖一起删）`);
  }

  return { schema: 1, apiVersion: PLUGIN_API_VERSION, cats };
}

/** 插件自带的立绘：只有声明了 `portrait` 的插件才有。复制到 web 由 `npm run roster` 做。 */
export interface PortraitSource {
  id: string;
  file: string;
}

export async function portraitSources(pluginsDir: string | string[]): Promise<PortraitSource[]> {
  // 两个根都要收：第三方猫的立绘也在卷上，漏了它首页就只能退回兜底图
  const roots = Array.isArray(pluginsDir) ? pluginsDir : [pluginsDir];
  const out: PortraitSource[] = [];
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const read = await readPluginManifest(path.join(root, entry.name));
      if (!read.manifest?.portrait) continue;
      out.push({
        id: read.manifest.id,
        file: path.join(root, entry.name, read.manifest.portrait),
      });
    }
  }
  return out;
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
