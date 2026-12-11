import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildRoster,
  renderRosterJson,
  renderRosterModule,
  type RosterCopy,
} from '../../packages/core/src/plugins/roster.ts';

/**
 * 名册静态化（P5，DEV-PLAN §3.6 第 1 条）的门禁。
 *
 * 这条链有三段，各验一段：
 * 1. **派生结果**与 `web/cat-roster.js` 的替代品 `web/roster.js` / `web/roster.json` 逐字一致
 *    —— 手改生成物、或改完 `agent.md` 忘了跑 `npm run roster`，这里会红；
 * 2. **六个 id 双向一一对应**：插件里的猫都在名册里，名册里也没有已删除的猫；
 * 3. **生成的模块真能被浏览器那头 import**，`profileFor` 拿到的名字要等于 `agent.md` 里的
 *    —— 派生逻辑错位（比如把 role 塞进 name）只有这条能发现。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const WEB = path.join(repoRoot, 'web');
const PLUGINS = path.join(repoRoot, 'plugins', 'builtin');

async function loadCopy(): Promise<RosterCopy> {
  const module = (await import(pathToFileURL(path.join(WEB, 'cat-copy.js')).href)) as { CAT_COPY?: RosterCopy };
  if (!module.CAT_COPY) throw new Error('web/cat-copy.js 没有导出 CAT_COPY');
  return module.CAT_COPY;
}

describe('web 名册与插件定义一致', () => {
  it('roster.json / roster.js 逐字等于派生结果（改完插件别忘了 npm run roster）', async () => {
    const roster = await buildRoster(PLUGINS, await loadCopy());
    // Windows 工作区检出是 CRLF、生成器写的是 LF：归一之后再比，否则这条门禁会两边各红一次
    const read = async (file: string): Promise<string> =>
      (await readFile(file, 'utf8')).replace(/\r\n/g, '\n');
    expect(await read(path.join(WEB, 'roster.json'))).toBe(renderRosterJson(roster));
    expect(await read(path.join(WEB, 'roster.js'))).toBe(renderRosterModule(roster));
  });

  it('六个 id 与 plugins/builtin 里的猫双向一一对应', async () => {
    const roster = await buildRoster(PLUGINS, await loadCopy());
    const inRoster = roster.cats.map((cat) => cat.id).sort();

    const dirs = (await readdir(PLUGINS, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    const inPlugins: string[] = [];
    for (const dir of dirs) {
      try {
        const manifest = JSON.parse(await readFile(path.join(PLUGINS, dir.name, 'plugin.json'), 'utf8')) as {
          kind?: string;
        };
        if (manifest.kind === 'agent') inPlugins.push(dir.name);
      } catch {
        // 没有清单的目录：不是 P2 起的内置插件，跳过
      }
    }
    expect(inRoster).toEqual(inPlugins.sort());
  });

  it('生成的模块能直接 import：profileFor 的名字/职业与 agent.md 一致', async () => {
    const module = (await import(pathToFileURL(path.join(WEB, 'roster.js')).href)) as {
      CAT_ROSTER: Array<{ id: string; name: string; role: string; tint: string; greeting: string; intro: string }>;
      profileFor: (id: string) => { name?: string } | undefined;
      FALLBACK_PORTRAIT: string;
    };
    expect(module.CAT_ROSTER.length).toBeGreaterThan(0);
    expect(module.FALLBACK_PORTRAIT).toBe('postcat');

    for (const cat of module.CAT_ROSTER) {
      // agent.md 是唯一真相：名字与职业必须逐字相同
      const agentMd = await readFile(path.join(PLUGINS, cat.id, 'agent.md'), 'utf8');
      expect(agentMd).toContain(`name: ${cat.name}`);
      expect(agentMd).toContain(`role: ${cat.role}`);
      // 主色取自 cat.palette.coat（立绘上色用），不是手写的
      expect(agentMd).toContain(`coat: "${cat.tint}"`);
      // 台词必须有人写：空字符串就是首页上一只不说话的空壳
      expect(cat.greeting.length).toBeGreaterThan(0);
      expect(cat.intro.length).toBeGreaterThan(20);
      expect(module.profileFor(cat.id)?.name).toBe(cat.name);
    }
    expect(module.profileFor('没有这只猫')).toBeUndefined();
  });

  it('新增猫却没写台词：派生直接报错，不静默给一个空壳条目', async () => {
    const copy = await loadCopy();
    const withoutPostcat: RosterCopy = { ...copy };
    delete withoutPostcat.postcat;
    await expect(buildRoster(PLUGINS, withoutPostcat)).rejects.toThrow(/web\/cat-copy\.js 里没有它的台词/);
  });

  it('台词表里留着已删掉的猫：也报错（提示把死掉的那条一起删）', async () => {
    const copy = await loadCopy();
    const withGhost: RosterCopy = { ...copy, 'ghost-cat': { room: 'L', greeting: '喵', intro: '我是一只不存在的猫。' } };
    await expect(buildRoster(PLUGINS, withGhost)).rejects.toThrow(/已不存在的猫：ghost-cat/);
  });
});
