#!/usr/bin/env tsx
/**
 * P5 验收脚本：**3D 首页访客零 `/api` 请求**。
 *
 * 为什么值得单独一个脚本：这条规则靠人眼看是看不出来的——页面能正常动，但某一版
 * 顺手加了个「加载时拉一下名册」的 fetch，整页缓存就废了，而所有测试还是绿的。
 * 所以用真 Chrome 打开真首页，把 CDP 抓到的请求逐条列出来，出现 `/api/` 就算失败。
 *
 * 它做三件事：
 * 1. 用 `buildApp()` 起一个最小宿主（只要静态站，不读 config/data）；
 * 2. 无头 Chrome 打开 `/`，采 `Network.requestWillBeSent`；
 * 3. 打印全部请求，断言没有 `/api/`，然后**连 profile 一起删掉**。
 *
 * 用法：`npm run verify:home`。Chrome 路径可用 `CHROME_PATH` 覆盖。
 * **不进 `npm run check`**：CI 里没有 Chrome，这是发布前的验收动作。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rm, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../packages/core/src/app.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/**
 * 等场景真的站起来再收网。
 *
 * 首页是 3D 的：`home-ext.js` 要等一百多个模型/贴图加载完才被 `import()`，
 * 固定等 3 秒会采到「还没接手」的演示猫（第一版就是这么误判的）。
 * 所以改成**轮询场景状态**，拿到全部 id 再静一小会儿，让尾随请求都进网。
 */
const BOOT_TIMEOUT_MS = 60_000;
const SETTLE_MS = 800;

function chromeCandidates(): string[] {
  const env = process.env;
  const out: string[] = [];
  if (env.CHROME_PATH) out.push(env.CHROME_PATH);
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
    if (!base) continue;
    out.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  out.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  return out;
}

function findChrome(): string {
  const found = chromeCandidates().find((candidate) => candidate && existsSync(candidate));
  if (!found) throw new Error('找不到 Chrome；用 CHROME_PATH 指定可执行文件');
  return found;
}

/** 极简 CDP 客户端：只需要「记下网络请求」这一件事，不引 puppeteer。 */
class Cdp {
  private nextId = 0;
  private readonly waiting = new Map<number, (value: unknown) => void>();
  private readonly listeners: Array<(method: string, params: Record<string, unknown>) => void> = [];

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      if (message.id !== undefined) {
        const resolve = this.waiting.get(message.id);
        this.waiting.delete(message.id);
        if (message.error) throw new Error(`CDP ${message.id}: ${message.error.message ?? '未知错误'}`);
        resolve?.(message.result);
        return;
      }
      for (const listener of this.listeners) listener(message.method ?? '', message.params ?? {});
    });
  }

  static async connect(url: string): Promise<Cdp> {
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error(`连不上 CDP：${url}`)), { once: true });
    });
    return new Cdp(socket);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = (this.nextId += 1);
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  on(listener: (method: string, params: Record<string, unknown>) => void): void {
    this.listeners.push(listener);
  }

  close(): void {
    this.socket.close();
  }
}

/** 读 Chrome 写在 profile 里的调试端口（`--remote-debugging-port=0` 时用它）。 */
async function devtoolsPort(profile: string): Promise<number> {
  const file = path.join(profile, 'DevToolsActivePort');
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const raw = await readFile(file, 'utf8');
      const port = Number(raw.split(/\r?\n/)[0]);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // 还没写出来，等一下再看
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`Chrome 没有写出调试端口（${file}）`);
}

/** 轮询场景里的猫，直到名册全部到齐或超时。返回最后一次看到的 id 列表。 */
async function waitForCats(cdp: Cdp, expected: string[]): Promise<string[]> {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  let seen: string[] = [];
  while (Date.now() < deadline) {
    const evaluated = (await cdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify((window.__home?.cats ?? []).map((cat) => cat.id))',
      returnByValue: true,
    })) as { result?: { value?: string } };
    seen = JSON.parse(evaluated.result?.value ?? '[]') as string[];
    if (expected.every((id) => seen.includes(id))) return seen;
    await new Promise((done) => setTimeout(done, 200));
  }
  return seen;
}

async function firstPage(port: number): Promise<string> {  for (let attempt = 0; attempt < 50; attempt += 1) {
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
      type: string;
      webSocketDebuggerUrl: string;
    }>;
    const page = targets.find((target) => target.type === 'page');
    if (page) return page.webSocketDebuggerUrl;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error('Chrome 里没有可用的页面 target');
}

async function main(): Promise<void> {
  const app = await buildApp({ root: repoRoot, logger: false });
  let chrome: ReturnType<typeof spawn> | null = null;
  let profile: string | null = null;
  let cdp: Cdp | null = null;

  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('宿主没拿到端口');
    const home = `http://127.0.0.1:${address.port}/`;

    profile = await mkdtemp(path.join(tmpdir(), 'meow-home-probe-'));
    chrome = spawn(
      findChrome(),
      [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        // 关掉浏览器自己的后台联网，否则采到的是 Chrome 的杂音
        '--disable-background-networking',
        '--disable-component-update',
        `--user-data-dir=${profile}`,
        '--remote-debugging-port=0',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );

    const port = await devtoolsPort(profile);
    cdp = await Cdp.connect(await firstPage(port));

    const requests: string[] = [];
    cdp.on((method, params) => {
      if (method !== 'Network.requestWillBeSent') return;
      const request = params.request as { url?: string } | undefined;
      if (request?.url) requests.push(request.url);
    });
    await cdp.send('Network.enable');
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Page.navigate', { url: home });

    // 光「零请求」不够：名册模块坏了页面也会零请求（只是退回了演示猫）。
    // 所以等场景里真的站着名册上那几只——六个 id 齐了，才说明 roster.js 加载并被用上。
    const roster = JSON.parse(await readFile(path.join(repoRoot, 'web', 'roster.json'), 'utf8')) as {
      cats: Array<{ id: string }>;
    };
    const expected = roster.cats.map((cat) => cat.id);
    const inScene = await waitForCats(cdp, expected);
    await new Promise((done) => setTimeout(done, SETTLE_MS));

    const local = requests.filter((url) => url.startsWith(home));
    const api = local.filter((url) => url.includes('/api/'));
    console.log(`首页 ${home}`);
    console.log(`页面自身发出的请求 ${local.length} 条：`);
    for (const url of local) console.log(`  ${url.replace(home, '/')}`);
    if (local.length === 0) console.log('  （一条都没有——脚本可能没跑起来，先看下面那条失败）');
    console.log(`场景里的猫 ${inScene.length} 只：${inScene.join(', ') || '（空）'}`);

    if (api.length > 0) {
      console.error(`\n访客零请求被破坏：首屏发了 ${api.length} 条 /api 请求`);
      for (const url of api) console.error(`  ${url}`);
      process.exitCode = 1;
      return;
    }
    if (local.length === 0) {
      console.error('\n一条请求都没采到：说明首页连静态资源都没加载，先确认 web/index.html 在。');
      process.exitCode = 1;
      return;
    }
    const missing = expected.filter((id) => !inScene.includes(id));
    if (missing.length > 0) {
      console.error(`\n场景里缺猫：${missing.join(', ')}（名册模块没生效，或首屏脚本报错）`);
      process.exitCode = 1;
      return;
    }
    console.log('\n通过：首屏零 /api 请求，且六个 id 全部来自 web/roster.json。');
  } finally {
    cdp?.close();
    if (chrome && chrome.exitCode === null) chrome.kill();
    await app.close();
    if (profile) {
      // Windows 上 Chrome 退出后还会短暂占着 profile，重试几次再放弃
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          await rm(profile, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((done) => setTimeout(done, 200));
        }
      }
    }
  }
}

await main();
