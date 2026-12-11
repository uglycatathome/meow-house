import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHouse, type House } from '../../packages/core/src/house.ts';
import { validateManifest } from '../../packages/sdk/src/manifest.ts';
import { cleanupTempDirs, makeTempRoot, seedFromExamples } from '../core/helpers.ts';

/**
 * panel 插件：静态页由宿主按 `/plugins/<id>/<version>/...` 托管，iframe 沙箱加载。
 *
 * 这一组盯的是三类容易出事的边界：
 * 1. **清单**：panel 必须 v2，且必须有 panel 字段；
 * 2. **路径**：入口必须在插件目录内（否则静态路由就是任意文件读取）；
 * 3. **托管**：版本不符 / 非面板插件 / 无会话一律不得返回内容。
 */

const opened: House[] = [];

afterEach(async () => {
  for (const house of opened.splice(0)) {
    // LogStore.append 是异步队列，app.close() 不等它；不 flush 会在 Windows 上删目录失败
    await house.logStore.flush();
    await house.app.close();
  }
  await cleanupTempDirs();
});

async function makeHouse(): Promise<House> {
  const paths = await makeTempRoot('meow-panel-');
  await seedFromExamples(paths);
  await mkdir(paths.plugins, { recursive: true });
  const house = await createHouse({ paths, secret: 'test-master', logger: false });
  opened.push(house);
  return house;
}

async function writePanelPlugin(
  root: string,
  id: string,
  options: { panel?: string; version?: string; apiVersion?: number } = {},
): Promise<void> {
  const dir = path.join(root, id);
  await mkdir(path.join(dir, 'dist'), { recursive: true });
  await writeFile(path.join(dir, 'dist', 'panel.html'), '<!doctype html><title>面板</title>', 'utf8');
  await writeFile(path.join(dir, 'dist', 'app.js'), 'console.log("panel");\n', 'utf8');
  await writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify(
      {
        id,
        kind: 'panel',
        apiVersion: options.apiVersion ?? 2,
        version: options.version ?? '0.1.0',
        name: `测试面板 ${id}`,
        description: '只在测试里存在的面板',
        panel: options.panel ?? 'dist/panel.html',
        permissions: [],
      },
      null,
      2,
    ),
    'utf8',
  );
}

async function writeActionPlugin(root: string, id: string): Promise<void> {
  const dir = path.join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'action.md'),
    [
      '---',
      'schema: 1',
      `id: ${id}`,
      'name: 测试动作',
      'room: living-room',
      'params: []',
      'io: { read: [], write: [] }',
      'ai: null',
      'onError: stop',
      'script: main.ts',
      'prompt: null',
      '---',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(path.join(dir, 'main.ts'), 'export default async () => null;\n', 'utf8');
  await writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ id, kind: 'action', apiVersion: 2, version: '0.1.0', name: id, permissions: [] }, null, 2),
    'utf8',
  );
}

async function adminCookie(house: House): Promise<string> {
  const { sid } = await house.sessions.create({ username: 'root', role: 'admin' });
  return `mimi_sid=${sid}`;
}

describe('panel 清单规则', () => {
  const base = {
    id: 'hello-panel',
    kind: 'panel',
    version: '0.1.0',
    name: '问候面板',
    panel: 'dist/panel.html',
    permissions: [],
  };

  it('apiVersion 2 + panel 字段才通过', () => {
    expect(validateManifest({ ...base, apiVersion: 2 }).ok).toBe(true);
  });

  it('v1 的面板被拒：面板能力随 v2 定稿，v1 写了也不会生效', () => {
    const result = validateManifest({ ...base, apiVersion: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.some((issue) => issue.field === 'apiVersion' && /panel 需要 apiVersion 2/.test(issue.message))).toBe(true);
    }
  });

  it('缺 panel 字段被拒', () => {
    const { panel: _panel, ...rest } = base;
    const result = validateManifest({ ...rest, apiVersion: 2 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.some((issue) => issue.field === 'panel')).toBe(true);
  });
});

describe('面板注册与静态托管', () => {
  it('装上就出现在面板表里，URL 带版本号', async () => {
    const house = await makeHouse();
    await writePanelPlugin(house.paths.plugins, 'hello-panel');
    await house.panels.load();

    expect(house.panels.errorList()).toEqual([]);
    const [panel] = house.panels.list();
    expect(panel?.id).toBe('hello-panel');
    expect(panel?.url).toBe('/plugins/hello-panel/0.1.0/panel.html');
    expect(panel?.assetDir.endsWith(path.join('hello-panel', 'dist'))).toBe(true);
  });

  it('只认管理员；版本不符、非面板插件、点文件、越界一律 404', async () => {
    const house = await makeHouse();
    await writePanelPlugin(house.paths.plugins, 'hello-panel');
    await writeActionPlugin(house.paths.plugins, 'hello-action');
    await house.panels.load();

    // 没登录：连元数据都不给
    expect((await house.app.inject({ url: '/api/panels' })).statusCode).toBe(401);
    expect((await house.app.inject({ url: '/plugins/hello-panel/0.1.0/panel.html' })).statusCode).toBe(401);

    // 会员也不行：面板是管理面
    const user = await house.sessions.create({ username: 'member', role: 'member' });
    expect(
      (
        await house.app.inject({
          url: '/plugins/hello-panel/0.1.0/panel.html',
          headers: { cookie: `mimi_sid=${user.sid}` },
        })
      ).statusCode,
    ).toBe(403);

    const cookie = await adminCookie(house);
    const ok = await house.app.inject({
      url: '/plugins/hello-panel/0.1.0/panel.html',
      headers: { cookie },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('<title>面板</title>');
    expect(ok.headers['cache-control']).toContain('immutable');
    expect(ok.headers['content-security-policy']).toContain("frame-ancestors 'self'");

    // 静态资源同样按版本托管
    const asset = await house.app.inject({
      url: '/plugins/hello-panel/0.1.0/app.js',
      headers: { cookie },
    });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['content-type']).toContain('text/javascript');

    const meta = await house.app.inject({ url: '/api/panels', headers: { cookie } });
    expect(meta.statusCode).toBe(200);
    expect(meta.json().panels).toEqual([
      { id: 'hello-panel', name: '测试面板 hello-panel', version: '0.1.0', description: '只在测试里存在的面板', url: panelUrl() },
    ]);

    const cases = [
      '/plugins/hello-panel/9.9.9/panel.html', // 版本不符 = 换过内容却没换 URL
      '/plugins/hello-panel/0.1.0/%2e%2e/plugin.json', // 路径穿越
      '/plugins/hello-panel/0.1.0/.env', // 点文件
      '/plugins/hello-action/0.1.0/main.ts', // 非面板插件不该被静态托管
      '/plugins/not-installed/0.1.0/panel.html',
    ];
    for (const url of cases) {
      const res = await house.app.inject({ url, headers: { cookie } });
      expect(res.statusCode, url).toBe(404);
    }
  });

  it('面板入口缺失：记错但不影响整座小屋启动，面板表里不出现', async () => {
    const house = await makeHouse();
    await writePanelPlugin(house.paths.plugins, 'broken-panel', { panel: 'dist/missing.html' });
    await house.panels.load();

    expect(house.panels.list()).toEqual([]);
    expect(house.panels.errorList()[0]?.id).toBe('broken-panel');
    expect(house.panels.errorList()[0]?.error).toContain('面板页不存在');
    // 内核照常可用：面板只是界面，不该让猫和动作一起停摆
    expect((await house.app.inject({ url: '/api/health' })).statusCode).toBe(200);
  });

  it('入口路径跑出插件目录：直接记错，不把它当静态根', async () => {
    const house = await makeHouse();
    await writePanelPlugin(house.paths.plugins, 'escape-panel', { panel: '../escape.html' });
    await house.panels.load();
    expect(house.panels.list()).toEqual([]);
    expect(house.panels.errorList()[0]?.error).toMatch(/点段|跑出/);
  });
});

function panelUrl(): string {
  return '/plugins/hello-panel/0.1.0/panel.html';
}
