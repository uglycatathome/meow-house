import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveHousePaths } from '../../../packages/core/src/paths.ts';
import { registerInvestRoutes } from '../../../packages/core/src/routes/invest.ts';

/**
 * 客厅电视的两个接口：只读公开快照、拼给登录用户看的几行。
 * 重点是「有快照就有字、缺字段降级、缺文件 503」——首页把 503 显示成「日报还没送到」。
 */
const roots: string[] = [];
const apps: Array<ReturnType<typeof Fastify>> = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function boot(files: Record<string, unknown>) {
  const root = await mkdtemp(path.join(tmpdir(), 'meow-invest-'));
  roots.push(root);
  const pub = path.join(root, 'research', 'invest-cat', 'output', 'public');
  await mkdir(pub, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await writeFile(path.join(pub, name), JSON.stringify(body));
  }
  const app = Fastify({ logger: false });
  apps.push(app);
  registerInvestRoutes(app, { paths: resolveHousePaths(root) });
  return app;
}

const market = { as_of: '2026-12-11', label: '熊市' };
const temperature = {
  as_of: '2026-12-17',
  label: '正常',
  temperature: 47.2,
  position_percentile: 60.2,
  median_temp: 40.2,
};
const position = { as_of: '2026-12-11', equity: 15, dividend: 42, bond: 43 };

describe('GET /api/invest/daily', () => {
  it('按快照拼出三行：市场环境、温度、免责', async () => {
    const app = await boot({ 'market_state.json': market, 'temperature.json': temperature });
    const res = await app.inject({ method: 'GET', url: '/api/invest/daily' });
    expect(res.statusCode).toBe(200);
    const json = res.json();
    expect(json.body).toBe(
      '市场环境：熊市（截至 2026-12-11）\n' +
        '当前温度 47.2，挡位 正常，高于历史上 60% 的交易日（历史中位温度 40.2），截至 2026-12-17\n' +
        '温度只描述当前位置，不预测见顶或见底。',
    );
    expect(json.market_as_of).toBe('2026-12-11');
    expect(json.temperature_as_of).toBe('2026-12-17');
    expect(typeof json.temperature_age_days).toBe('number');
  });

  it('温度快照缺数字时退成短句，不因为少一个字段黑屏', async () => {
    const app = await boot({
      'market_state.json': market,
      'temperature.json': { as_of: '2026-12-17', label: '正常' },
    });
    const json = (await app.inject({ method: 'GET', url: '/api/invest/daily' })).json();
    expect(json.body).toContain('当前温度：正常（截至 2026-12-17）');
  });

  it('缺 market_state.json 返回 503（首页会提示日报还没送到）', async () => {
    const app = await boot({ 'temperature.json': temperature });
    const res = await app.inject({ method: 'GET', url: '/api/invest/daily' });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toContain('market_state.json');
  });

  it('as_of 不是 YYYY-MM-DD 返回 503', async () => {
    const app = await boot({
      'market_state.json': { as_of: '12/11', label: '熊市' },
      'temperature.json': temperature,
    });
    const res = await app.inject({ method: 'GET', url: '/api/invest/daily' });
    expect(res.statusCode).toBe(503);
    expect(res.json().message).toContain('as_of');
  });
});

describe('GET /api/invest/position', () => {
  it('没有 label 时按三档配比拼一句仓位建议', async () => {
    const app = await boot({ 'position.json': position });
    const json = (await app.inject({ method: 'GET', url: '/api/invest/position' })).json();
    expect(json.body).toBe('仓位建议（截至 2026-12-11）：权益 15% · 红利 42% · 债券 43%');
    expect(json.position).toMatchObject({ as_of: '2026-12-11' });
  });

  it('快照自带的 label 优先', async () => {
    const app = await boot({ 'position.json': { ...position, label: '仓位照旧' } });
    const json = (await app.inject({ method: 'GET', url: '/api/invest/position' })).json();
    expect(json.body).toBe('仓位照旧');
  });

  it('既没 label 也没数字时给保底文案', async () => {
    const app = await boot({ 'position.json': { as_of: '2026-12-11' } });
    const json = (await app.inject({ method: 'GET', url: '/api/invest/position' })).json();
    expect(json.body).toBe('仓位快照已就绪');
  });

  it('缺 position.json 返回 503', async () => {
    const app = await boot({});
    const res = await app.inject({ method: 'GET', url: '/api/invest/position' });
    expect(res.statusCode).toBe(503);
  });
});
