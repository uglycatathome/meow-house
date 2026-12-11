#!/usr/bin/env tsx
/**
 * 名册静态化：把 `plugins/builtin` 里的猫派生成 `web/roster.json` 与 `web/roster.js`。
 *
 * 为什么要有这一步（DEV-PLAN §3.6 第 1 条）：首页访客零 `/api` 请求是硬规则，
 * 但插件能加猫之后名册也不能靠手抄。于是拆成两半——
 * - 机器知道的（id / 名字 / 职业 / 品种 / 主色 / 立绘 / 动作 / 排班）：从定义文件派生；
 * - 只有人知道的（站在哪个房间、说什么话）：留在 `web/cat-copy.js`。
 *
 * 两个输出文件由同一份派生结果渲染：
 * - `web/roster.json` 给 `/api/roster` 与排障（数据）；
 * - `web/roster.js` 给 3D 首页同步 import（模块），避免首页为了一份名册去发请求。
 *
 * 用法：
 *   npm run roster          # 写盘（部署时/改完插件后跑）
 *   npm run roster:check    # 逐字节比对，有差异非零退出（进 npm run check）
 *
 * **它不是构建镜像的一部分**：插件目录挂在卷上，改完插件跑一次本脚本即可生效，
 * 不需要重建镜像——这正是 P5「不重建镜像即生效」的落点。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildRoster,
  portraitSources,
  renderRosterJson,
  renderRosterModule,
  type RosterCopy,
} from '../packages/core/src/plugins/roster.ts';
import { PLUGINS_DIR } from './plugin-manifests.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(repoRoot, 'web');
const JSON_PATH = path.join(WEB, 'roster.json');
const MODULE_PATH = path.join(WEB, 'roster.js');
const COPY_PATH = path.join(WEB, 'cat-copy.js');
const PORTRAITS = path.join(WEB, 'assets', 'portraits');

async function loadCopy(): Promise<RosterCopy> {
  // 人工文案是 ESM（浏览器直接跑），这里动态 import：不改 web/ 的写法，也不给它套类型
  const module = (await import(pathToFileURL(COPY_PATH).href)) as { CAT_COPY?: RosterCopy };
  if (!module.CAT_COPY) throw new Error(`${COPY_PATH} 没有导出 CAT_COPY`);
  return module.CAT_COPY;
}

/**
 * 把插件自带的立绘复制到 `web/assets/portraits/<id>.webp`。
 *
 * 为什么必须复制而不是让首页去插件目录取图：**访客零 `/api` 请求**是硬规则，
 * 首页只能读静态资源。所以立绘在「派生名册」这一步落地，和名册本身一样是生成物。
 * 内容一样就不写盘（避免每次部署都改动 mtime）。
 */
export async function syncPortraits(
  pluginsDir: string | string[],
  portraitsDir: string,
  mode: 'write' | 'check',
): Promise<{ copied: string[]; drift: string[] }> {
  const copied: string[] = [];
  const drift: string[] = [];
  for (const item of await portraitSources(pluginsDir)) {
    const target = path.join(portraitsDir, `${item.id}.webp`);
    const source = await readFile(item.file).catch(() => null);
    if (!source) {
      drift.push(`${item.id}: 声明了立绘但插件目录里没有 portrait.webp`);
      continue;
    }
    const existing = await readFile(target).catch(() => null);
    if (existing && existing.equals(source)) continue;
    if (mode === 'check') {
      drift.push(`${target} 与插件里的 portrait.webp 不一致（跑 npm run roster）`);
      continue;
    }
    await mkdir(portraitsDir, { recursive: true });
    await writeFile(target, source);
    copied.push(item.id);
  }
  return { copied, drift };
}

async function main(): Promise<void> {
  const check = process.argv.includes('--check');
  // 门禁只认仓库那一份（环境变量不能换掉门禁的目标）；部署时把内置与外挂都收进来——
  // 分开扫描根之后，漏掉任何一边都会让「装一只第三方猫，首页就能看见」变成空话。
  const external = process.env.MEOW_PLUGINS_DIR ? path.resolve(process.env.MEOW_PLUGINS_DIR) : null;
  const pluginsDir = check
    ? PLUGINS_DIR
    : external && external !== path.resolve(PLUGINS_DIR)
      ? [PLUGINS_DIR, external]
      : PLUGINS_DIR;

  if (check) {
    // 门禁：严格模式。缺台词、缺立绘、覆盖表里留着已删的猫，一律红。
    const roster = await buildRoster(pluginsDir, await loadCopy(), {
      strict: true,
      portraitsDir: PORTRAITS,
    });
    const expected: Array<{ file: string; body: string }> = [
      { file: JSON_PATH, body: renderRosterJson(roster) },
      { file: MODULE_PATH, body: renderRosterModule(roster) },
    ];
    const { drift: portraitDrift } = await syncPortraits(pluginsDir, PORTRAITS, 'check');
    return verify(expected, roster.cats.length, portraitDrift);
  }

  // 部署：宽松模式。缺台词/缺图只警告——卷上只装第三方插件是正常状态。
  const warnings: string[] = [];
  const { copied, drift } = await syncPortraits(pluginsDir, PORTRAITS, 'write');
  const roster = await buildRoster(pluginsDir, await loadCopy(), {
    portraitsDir: PORTRAITS,
    onWarn: (message) => warnings.push(message),
  });
  await writeFile(JSON_PATH, renderRosterJson(roster), 'utf8');
  await writeFile(MODULE_PATH, renderRosterModule(roster), 'utf8');
  console.log(`已写入 web/roster.json 与 web/roster.js：${roster.cats.length} 只猫`);
  for (const cat of roster.cats) {
    console.log(`  ${cat.id}  ${cat.name}（${cat.role}）  ${cat.schedule.join(' ')}`);
  }
  if (copied.length > 0) console.log(`已复制立绘：${copied.join(', ')}`);
  for (const line of [...drift, ...warnings]) console.warn(`  ! ${line}`);
}

/** 逐字节比对两个生成物；`--check` 与测试共用同一套口径（CRLF 归一）。 */
async function verify(
  expected: Array<{ file: string; body: string }>,
  catCount: number,
  portraitDrift: string[],
): Promise<void> {
  const drift: string[] = [...portraitDrift];
  for (const item of expected) {
    const actual = await readFile(item.file, 'utf8').catch(() => null);
    // 比较前把 CRLF 归一成 LF：Windows 工作区是 CRLF、CI 检出是 LF，
    // 不归一的话「同一份生成结果」会在两边各红一次（lock 那边同款处理）
    const normalized = actual === null ? null : actual.replace(/\r\n/g, '\n');
    if (normalized === null) drift.push(`${path.relative(repoRoot, item.file)} 不存在`);
    else if (normalized !== item.body) drift.push(`${path.relative(repoRoot, item.file)} 与插件派生结果不一致`);
  }
  if (drift.length > 0) {
    console.error('名册与插件定义不同步：');
    for (const line of drift) console.error(`  - ${line}`);
    console.error('跑 `npm run roster` 重新生成（改过 agent.md / cat-copy.js 之后必须跑）。');
    process.exit(1);
  }
  console.log(`名册校验通过：${catCount} 只猫与 plugins/builtin 一致`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
