import { createServer, type Server } from 'node:http';
import { cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { encryptSecret } from '../../packages/core/src/config/secrets.ts';
import { createHouse, type House } from '../../packages/core/src/house.ts';
import type { HousePaths } from '../../packages/core/src/paths.ts';
import { makeTempRoot } from '../core/helpers.ts';
import { writeAgent } from '../core/agents/builders.ts';

/**
 * P1 的验收：**抓取 → 归档 → 精选 → 入队** 整条链跑真代码。
 *
 * 两处「假」都是网络对端，不是逻辑：
 * - 一个本地 RSS 站，喂固定条目（不碰外网，跑多少遍都一样）；
 * - 一个 OpenAI 兼容的假模型站，按请求内容回分类结果/选稿结果。
 * 其余全是真件：真 `agents/` `actions/` 里的脚本、真运行器、真内部路由、
 * 真 AI 网关（含解密与用量账本）、真 `data/` 落盘。
 *
 * 为什么坚持走真内部路由：动作拿能力的唯一通道是 `ctx`，`ctx` 打到
 * `/api/internal/*`。绕开它写个旁路，「能跑」证明不了「权限与记录也对」。
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

const opened: House[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const house of opened.splice(0)) {
    await house.scheduler.stop();
    await house.reload.close();
    await house.app.close();
  }
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('本地服务没有拿到端口');
  return address.port;
}

const ITEMS = [
  { title: '示例科技新闻一', link: 'https://example.com/news/one.html', description: '一条示例摘要' },
  { title: '示例科技新闻二', link: 'https://example.com/news/two.html', description: '另一条示例摘要' },
];

/** 本地 RSS 站：pubDate 取「现在」，否则会被 rss-fetch 的时效窗口丢掉。 */
async function startFeed(): Promise<string> {
  const server = createServer((request, response) => {
    if (request.url !== '/feed.xml') {
      response.writeHead(404).end('not found');
      return;
    }
    const now = new Date().toUTCString();
    const items = ITEMS.map(
      (item) =>
        `<item><title>${item.title}</title><link>${item.link}</link>` +
        `<description>${item.description}</description><pubDate>${now}</pubDate></item>`,
    ).join('');
    response
      .writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8' })
      .end(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>` +
        `<title>本地夹具</title><link>https://example.com/</link>${items}</channel></rss>`);
  });
  const port = await listen(server);
  return `http://127.0.0.1:${port}/feed.xml`;
}

/**
 * 假模型站：按请求内容分派，模拟「分类」与「选稿」两种问法。
 *
 * 它不做任何判断——分类全给 `invest`，选稿只挑第 0 条。这样断言可以写死，
 * 而链路上真正要验的东西（鉴权、io 校验、JSON 解析、记录形状）全在真代码里。
 */
async function startAi(): Promise<string> {
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => (raw += chunk));
    request.on('end', () => {
      let content = '{}';
      try {
        const body = JSON.parse(raw) as { messages?: Array<{ role: string; content: string }> };
        const last = body.messages?.at(-1)?.content ?? 'null';
        const payload = JSON.parse(last) as unknown;
        if (Array.isArray(payload)) {
          content = JSON.stringify(
            payload.map((item) => ({
              ...(item as Record<string, unknown>),
              category: 'invest',
              summary: '示例摘要：这条值得看一眼。',
              why: '示例理由：与订阅者的关注点相关。',
            })),
          );
        } else if (payload && typeof payload === 'object' && Array.isArray((payload as { items?: unknown[] }).items)) {
          const items = (payload as { items: Array<{ title: string }> }).items;
          content = JSON.stringify({
            items: items[0]
              ? [{ index: 0, title: items[0].title, advice: '示例建议：留意这条', why: '示例理由：影响面较大。' }]
              : [],
          });
        }
      } catch {
        content = '{"items":[]}';
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          choices: [{ message: { content } }],
          usage: { prompt_tokens: 32, completion_tokens: 16 },
        }),
      );
    });
  });
  const port = await listen(server);
  return `http://127.0.0.1:${port}/v1`;
}

const CHANNELS = [
  { id: 'news-feed', zone: 'inbox', retention: 'short', subscribable: false },
  { id: 'news-raw', zone: 'inbox', retention: 'short', subscribable: false },
  ...['invest', 'startup', 'side', 'career', 'topic', 'life'].map((name) => ({
    id: `news-${name}`,
    zone: 'channels',
    retention: 'normal',
    subscribable: true,
  })),
  { id: 'invest-weekly', zone: 'channels', retention: 'forever', subscribable: false },
  { id: 'invest-position', zone: 'channels', retention: 'forever', subscribable: false },
];

function channelsMd(): string {
  return [
    '---',
    'schema: 1',
    'kind: channels',
    'channels:',
    ...CHANNELS.flatMap((channel) => [
      `  - id: ${channel.id}`,
      `    title: ${channel.id}`,
      `    description: 端到端测试用的频道`,
      `    zone: ${channel.zone}`,
      `    retention: ${channel.retention}`,
      `    subscribable: ${channel.subscribable}`,
    ]),
    '---',
    '',
  ].join('\n');
}

/**
 * 临时根：示例配置打底，只改「会连外网」与「测试要精确控制」的四份文件。
 * 示例里的 users / deliverers / site 原样保留，别为了测试编一套假配置，
 * 否则验的就不是真配置解析。
 */
async function prepareRoot(
  feedUrl: string,
  aiUrl: string,
  providerId = 'test-provider',
): Promise<HousePaths> {
  const paths = await makeTempRoot('meow-e2e-');
  await cp(path.join(repoRoot, 'config-example'), paths.config, { recursive: true });
  await cp(path.join(repoRoot, 'data-example'), paths.data, { recursive: true });
  await mkdir(paths.data, { recursive: true });

  await writeFile(path.join(paths.config, 'channels.md'), channelsMd(), 'utf8');

  await writeFile(
    path.join(paths.config, 'sources.md'),
    [
      '---',
      'schema: 1',
      'kind: sources',
      'sources:',
      '  - id: test-feed',
      '    channel: news-feed',
      '    type: rss',
      '    title: 本地夹具源',
      `    url: ${feedUrl}`,
      '    enabled: true',
      '    max_items: 20',
      '    tags:',
      '      - test',
      '---',
      '',
    ].join('\n'),
    'utf8',
  );

  await writeFile(
    path.join(paths.config, 'providers.md'),
    [
      '---',
      'schema: 1',
      'kind: providers',
      'providers:',
      `  - id: ${providerId}`,
      `    base_url: ${aiUrl}`,
      `    api_key_enc: ${encryptSecret('test-key', 'test-master')}`,
      '    default_model: test-model',
      '    enabled: true',
      '    limits:',
      '      rpm: 600',
      '      timeoutSec: 30',
      '---',
      '',
    ].join('\n'),
    'utf8',
  );

  await writeFile(
    path.join(paths.config, 'subscriptions.md'),
    [
      '---',
      'schema: 1',
      'kind: subscriptions',
      'subscriptions:',
      '  - username: owner',
      '    enabled: true',
      '    channels:',
      '      - daily-digest',
      '    deliverer: example-webhook',
      '    target: TEST_TARGET',
      '    profile: 端到端测试读者',
      '---',
      '',
    ].join('\n'),
    'utf8',
  );

  return paths;
}

function agentsFor(agentsDir: string): Promise<void> {
  return (async () => {
    await writeAgent(agentsDir, 'news-cat', {
      name: '测试记者',
      // 真动作、真参数：这一组就是老仓 news-editor 的「抓取 → 分类 → 归档」
      actions: [
        '  - { id: rss-fetch, mode: reference, params: { sourceChannel: news-feed, maxAgeHours: 24 } }',
        '  - { id: classify, mode: reference, params: {} }',
        '  - { id: archive, mode: reference, params: { channelPrefix: news } }',
      ],
      limits: '{ timeoutSec: 60, retries: 0, maxConcurrent: 1, misfire: skip }',
      io: '{ read: [news-feed], write: [news-invest, news-startup, news-side, news-career, news-topic, news-life] }',
      ai: '{ provider: test-provider, model: test-model, temperature: 0 }',
    });
    await writeAgent(agentsDir, 'digest-editor', {
      name: '测试主编',
      actions: [
        '  - { id: subs-collect, mode: reference, params: { lookbackHours: 24, historyDays: 7, maxItemsPerChannel: 0, maxItemsTotal: 0 } }',
        '  - { id: subs-personalize, mode: reference, params: {} }',
        '  - { id: subs-enqueue, mode: reference, params: {} }',
      ],
      limits: '{ timeoutSec: 60, retries: 0, maxConcurrent: 1, misfire: skip }',
      io: '{ read: [news-invest, news-startup, news-side, news-career, news-topic, news-life], write: [] }',
      ai: '{ provider: test-provider, model: test-model, temperature: 0 }',
    });
  })();
}

async function recordsIn(paths: HousePaths, channel: string): Promise<number> {
  const dir = path.join(paths.data, 'channels', channel);
  let days: string[] = [];
  try {
    days = await readdir(dir);
  } catch {
    return 0;
  }
  let count = 0;
  for (const day of days) {
    const files = await readdir(path.join(dir, day));
    count += files.filter((file) => file.endsWith('.md')).length;
  }
  return count;
}

describe('端到端：抓取 → 归档 → 精选 → 入队', () => {
  it('真 agents/actions 目录能整套加载：6 只猫、18 个动作，无加载错误', async () => {
    // 真定义里写死了 provider: deepseek，配置里就得有这一条——名册校验 provider 存在
    const paths = await prepareRoot(
      'https://example.com/feed.xml',
      'https://api.example.com/v1',
      'deepseek',
    );
    const house = await createHouse({
      paths,
      secret: 'test-master',
      agentsDir: path.join(repoRoot, 'agents'),
      actionsDir: path.join(repoRoot, 'actions'),
      logger: false,
    });
    opened.push(house);

    expect(house.registry.list().map((agent) => agent.id).sort()).toEqual([
      'butler-cat',
      'digest-editor',
      'doctor-cat',
      'invest-cat',
      'news-editor',
      'postcat',
    ]);
    expect(house.library.list()).toHaveLength(18);
    // 名册加载失败会被记在 errors 里而不是抛错，这里必须显式断言为空
    expect(house.registry.errorList()).toEqual([]);
    expect(house.library.errorsList()).toEqual([]);
  });

  it('两个班次跑完：频道有归档、outbox 有日报、data/runs 有账', async () => {
    const feedUrl = await startFeed();
    const aiUrl = await startAi();
    const paths = await prepareRoot(feedUrl, aiUrl);
    const agentsDir = path.join(paths.root, 'agents');
    await agentsFor(agentsDir);

    const house = await createHouse({
      paths,
      secret: 'test-master',
      agentsDir,
      actionsDir: path.join(repoRoot, 'actions'),
      logger: false,
    });
    opened.push(house);

    // 第一班：抓取 → 分类 → 归档
    const news = await house.scheduler.enqueue('news-cat', 'manual');
    expect(news?.status, JSON.stringify(news?.actions)).toBe('success');
    expect(news?.actions.map((action) => action.id)).toEqual(['rss-fetch', 'classify', 'archive']);
    expect(news?.actions.every((action) => action.status === 'success')).toBe(true);
    // rss-fetch 的逐源体检表是 console.log 出来的，必须进运行记录的「标准输出」
    expect(news?.output).toContain('抓取完成：2 条 / 1 个源');
    expect(await recordsIn(paths, 'news-raw')).toBe(1);
    expect(await recordsIn(paths, 'news-invest')).toBe(2);

    // 第二班：精选 → 入队（真 AI 网关、假模型对端）
    const digest = await house.scheduler.enqueue('digest-editor', 'manual');
    expect(digest?.status, JSON.stringify(digest?.actions)).toBe('success');
    expect(digest?.actions.map((action) => action.id)).toEqual([
      'subs-collect',
      'subs-personalize',
      'subs-enqueue',
    ]);
    expect(digest?.usage.prompt ?? 0).toBeGreaterThan(0);

    const pending = await house.outbox.pending({ dueOnly: false });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.username).toBe('owner');
    expect(pending[0]?.itemCount).toBe(1);
    expect(pending[0]?.markdown).toContain('定制日报');
    expect(pending[0]?.markdown).toContain('示例建议：留意这条');

    // 两次运行都要在 data/runs 下留记录（老仓的复盘素材，一字不改的形状）
    const newsRuns = await readdir(path.join(paths.data, 'runs', 'news-cat'));
    const digestRuns = await readdir(path.join(paths.data, 'runs', 'digest-editor'));
    expect(newsRuns.filter((file) => file.endsWith('.md'))).toHaveLength(1);
    expect(digestRuns.filter((file) => file.endsWith('.md'))).toHaveLength(1);
    const record = await readFile(path.join(paths.data, 'runs', 'news-cat', newsRuns[0]!), 'utf8');
    expect(record).toContain('schema: 3');
    expect(record).toContain('status: success');

    // 状态回到 idle，没有因为跑动作卡在 working
    expect(house.state.get('news-cat').state).toBe('idle');
    expect(house.state.get('digest-editor').state).toBe('idle');
  }, 120_000);
});
