import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildRoster,
  portraitSources,
  renderRosterJson,
  renderRosterModule,
  type RosterCopy,
} from '../../packages/core/src/plugins/roster.ts';
import { syncPortraits } from '../../scripts/build-roster.ts';
import { install } from '../../packages/cli/src/install.ts';
import { cleanupTempDirs, makeTempDir } from '../core/helpers.ts';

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

afterAll(cleanupTempDirs);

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

  it('六只猫的台词确实进了清单（迁移之后 web/cat-copy.js 是空的）', async () => {
    const copy = await loadCopy();
    expect(Object.keys(copy)).toEqual([]);
    for (const id of ['butler-cat', 'digest-editor', 'doctor-cat', 'invest-cat', 'news-editor', 'postcat']) {
      const manifest = JSON.parse(await readFile(path.join(PLUGINS, id, 'plugin.json'), 'utf8')) as {
        apiVersion?: number;
        copy?: { room?: string; greeting?: string; intro?: string };
      };
      expect(manifest.apiVersion).toBe(2);
      expect(manifest.copy?.room).toMatch(/^[LKDBSHG]$/);
      expect((manifest.copy?.greeting ?? '').length).toBeGreaterThan(0);
      expect((manifest.copy?.intro ?? '').length).toBeGreaterThan(20);
    }
  });
});

/**
 * 协议 v2 的分层：插件自带 → 房主覆盖 → 派生默认。
 *
 * 这三层各自都有「写错了会怎样」的答案，所以用夹具逐一验：
 * 缺台词在仓库门禁里必须报错（不能生成一个不说话的空壳），部署时只警告（卷上只有
 * 第三方插件是正常状态）；覆盖是逐字段的；立绘声明了就必须真有那个文件。
 */
describe('名册的 strict / loose 与覆盖优先级', () => {
  async function catFixture(options: {
    id: string;
    apiVersion?: 1 | 2;
    copy?: { room?: string; greeting?: string; intro?: string };
    portrait?: boolean;
  }): Promise<string> {
    const root = await makeTempDir('meow-roster-');
    const dir = path.join(root, options.id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, 'agent.md'),
      [
        '---',
        'schema: 3',
        `id: ${options.id}`,
        'cat: { name: 测试猫, role: 测试角色, breed: 三花, palette: { coat: "#c9a227", accent: "#8b5e34" } }',
        'triggers: [{ manual: true }]',
        'limits: { timeoutSec: 60, retries: 0, maxConcurrent: 1, misfire: skip }',
        'ai: { provider: p, model: m, temperature: 0 }',
        'io: { read: [], write: [] }',
        'actions: [{ id: noop, mode: reference, params: {} }]',
        '---',
        '',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(dir, 'plugin.json'),
      JSON.stringify(
        {
          id: options.id,
          kind: 'agent',
          apiVersion: options.apiVersion ?? 2,
          version: '0.1.0',
          name: '测试猫',
          breed: 'calico',
          entry: 'agent.md',
          permissions: [],
          ...(options.copy ? { copy: options.copy } : {}),
          ...(options.portrait ? { portrait: 'portrait.webp' } : {}),
        },
        null,
        2,
      ),
      'utf8',
    );
    if (options.portrait) await writeFile(path.join(dir, 'portrait.webp'), Buffer.from('fake-webp'), 'utf8');
    return path.dirname(dir);
  }

  it('仓库门禁（strict）：缺台词直接报错，不生成不说话的空壳', async () => {
    const plugins = await catFixture({ id: 'mute-cat', apiVersion: 1 });
    await expect(buildRoster(plugins, {}, { strict: true })).rejects.toThrow(/没有自带台词/);
  });

  it('部署（loose）：缺台词降级并警告，名册仍然可用', async () => {
    const plugins = await catFixture({ id: 'mute-cat', apiVersion: 1 });
    const warnings: string[] = [];
    const roster = await buildRoster(plugins, {}, { onWarn: (line) => warnings.push(line) });
    expect(roster.cats).toHaveLength(1);
    expect(roster.cats[0]?.greeting).toContain('正忙着');
    expect(roster.cats[0]?.intro).toBe('测试角色。');
    expect(roster.cats[0]?.room).toBe('L');
    expect(warnings.some((line) => line.includes('没有自带台词'))).toBe(true);
  });

  it('覆盖逐字段生效：只改 greeting，房间与介绍仍用插件自带的', async () => {
    const plugins = await catFixture({
      id: 'own-cat',
      copy: { room: 'K', greeting: '插件写的招呼', intro: '插件写的介绍' },
    });
    const roster = await buildRoster(plugins, { 'own-cat': { greeting: '房主改的招呼' } });
    expect(roster.cats[0]).toMatchObject({
      room: 'K',
      greeting: '房主改的招呼',
      intro: '插件写的介绍',
    });
  });

  it('覆盖表里留着已删的猫：strict 报错、loose 只警告', async () => {
    const plugins = await catFixture({ id: 'own-cat', copy: { greeting: '喵', intro: '介绍' } });
    const copy: RosterCopy = { 'ghost-cat': { greeting: '我早就不在了' } };
    await expect(buildRoster(plugins, copy, { strict: true })).rejects.toThrow(/已不存在的猫：ghost-cat/);

    const warnings: string[] = [];
    await buildRoster(plugins, copy, { onWarn: (line) => warnings.push(line) });
    expect(warnings.some((line) => line.includes('ghost-cat'))).toBe(true);
  });

  it('声明了立绘却没有那个文件：strict 报错；有了就进 portraitSources', async () => {
    const broken = await catFixture({ id: 'no-portrait-cat', copy: { greeting: '喵', intro: '介绍' }, portrait: false });
    // 手动写上 portrait 声明但不给文件
    const manifestPath = path.join(broken, 'no-portrait-cat', 'plugin.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    await writeFile(manifestPath, JSON.stringify({ ...manifest, portrait: 'portrait.webp' }, null, 2), 'utf8');
    await expect(buildRoster(broken, {}, { strict: true })).rejects.toThrow(/没有这个文件/);

    const good = await catFixture({
      id: 'with-portrait-cat',
      copy: { greeting: '喵', intro: '介绍' },
      portrait: true,
    });
    const sources = await portraitSources(good);
    expect(sources).toEqual([
      { id: 'with-portrait-cat', file: path.join(good, 'with-portrait-cat', 'portrait.webp') },
    ]);
  });

  it('npm run roster 把插件立绘复制进 web/assets/portraits，内容一样就不重写', async () => {
    const plugins = await catFixture({
      id: 'pic-cat',
      copy: { greeting: '喵', intro: '介绍' },
      portrait: true,
    });
    const portraits = await makeTempDir('meow-portraits-copy-');

    const first = await syncPortraits(plugins, portraits, 'write');
    expect(first.copied).toEqual(['pic-cat']);
    expect(await readFile(path.join(portraits, 'pic-cat.webp'), 'utf8')).toBe('fake-webp');

    // 第二次不该再写盘（避免每次部署都动 mtime）
    const second = await syncPortraits(plugins, portraits, 'write');
    expect(second.copied).toEqual([]);

    // 图被换掉之后，--check 模式要报出来
    await writeFile(path.join(portraits, 'pic-cat.webp'), 'other-bytes', 'utf8');
    const check = await syncPortraits(plugins, portraits, 'check');
    expect(check.drift.some((line) => line.includes('不一致'))).toBe(true);
  });

  it('第三方猫装进一座小屋就能进名册：不用改宿主的任何文件（v2 的正题）', async () => {
    const plugins = await catFixture({
      id: 'calico-cat',
      copy: { room: 'K', greeting: '锅还热着，先说事。', intro: '我是厨房里的那只，早餐前把新闻分好。' },
      portrait: true,
    });
    const house = await makeTempDir('meow-third-house-');
    await install(path.join(plugins, 'calico-cat'), {
      root: house,
      yes: true,
      noDeps: true,
      log: () => undefined,
    });

    // 名册只看插件目录 + 一个空着的覆盖表（等价于房主什么也没写）
    const installed = path.join(house, 'plugins', 'builtin');
    const portraits = await makeTempDir('meow-third-portraits-');
    await syncPortraits(installed, portraits, 'write');
    const roster = await buildRoster(installed, {}, { strict: true, portraitsDir: portraits });

    expect(roster.cats).toHaveLength(1);
    expect(roster.cats[0]).toMatchObject({
      id: 'calico-cat',
      room: 'K',
      greeting: '锅还热着，先说事。',
      portrait: 'calico-cat',
    });
    expect(await readFile(path.join(portraits, 'calico-cat.webp'), 'utf8')).toBe('fake-webp');
  });

  it('strict 会检查 web/assets/portraits 里到底有没有图', async () => {
    const plugins = await catFixture({ id: 'pic-cat', copy: { greeting: '喵', intro: '介绍' }, portrait: true });
    const emptyPortraits = await makeTempDir('meow-portraits-');
    await expect(
      buildRoster(plugins, {}, { strict: true, portraitsDir: emptyPortraits }),
    ).rejects.toThrow(/首页缺/);
  });
});
