import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { HousePaths } from '../paths.js';

/**
 * 公开快照随镜像分发，位于仓库根的固定目录（研究产物**不进仓**，运行时挂卷）。
 *
 * 引号里刻意不给绝对路径：门禁会拦住本机路径，而这里本来也只需要相对位置。
 */
export const INVEST_PUBLIC_DIR = path.join('research', 'invest-cat', 'output', 'public');

function fail(message: string, statusCode = 503): Error {
  return Object.assign(new Error(message), { statusCode });
}

async function readSnapshot(dir: string, name: string): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(path.join(dir, name), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('不是对象');
    return parsed as Record<string, unknown>;
  } catch {
    // 快照缺失/损坏一律 503：这是「还没算出来」，不是请求方的错
    throw fail(`invest 快照缺失或非法: ${name}`);
  }
}

const AS_OF = /^\d{4}-\d{2}-\d{2}$/;

function asOfOf(snapshot: Record<string, unknown>, name: string): string {
  const value = snapshot.as_of;
  if (typeof value !== 'string' || !AS_OF.test(value)) throw fail(`invest 快照 as_of 非法: ${name}`);
  return value;
}

function ageDays(asOf: string, now = new Date()): number {
  const days = (now.getTime() - Date.parse(`${asOf}T00:00:00Z`)) / 86400000;
  return Number.isFinite(days) ? Math.max(0, Math.round(days)) : 0;
}

/**
 * 客厅电视的数据源。
 *
 * **这一段是与投资猫解耦后的最小实现**：老仓这里 `import` 了
 * `actions/invest-regime/state.ts` 与 `invest-position/state.ts`（两只猫的插件代码）
 * 来做拼句与校验——内核不该依赖某个插件。P1 只做「读快照 + 校验 as_of + 拼一行」，
 * 真正的口径（牛市/熊市、温度分区、仓位文案）在 P2 交回插件，由插件自己产出这行文案。
 */
export function registerInvestRoutes(app: FastifyInstance, deps: { paths: HousePaths }): void {
  const dir = path.join(deps.paths.root, INVEST_PUBLIC_DIR);

  app.get('/api/invest/daily', async () => {
    const market = await readSnapshot(dir, 'market_state.json');
    const temperature = await readSnapshot(dir, 'temperature.json');
    const marketAsOf = asOfOf(market, 'market_state.json');
    const temperatureAsOf = asOfOf(temperature, 'temperature.json');

    const marketLabel = typeof market.label === 'string' ? market.label : '';
    const temperatureLabel = typeof temperature.label === 'string' ? temperature.label : '';
    const body = [marketLabel, temperatureLabel].filter(Boolean).join(' · ') || '快照已就绪';

    return {
      ok: true,
      body,
      market_as_of: marketAsOf,
      temperature_as_of: temperatureAsOf,
      temperature_age_days: ageDays(temperatureAsOf),
    };
  });

  app.get('/api/invest/position', async () => {
    const position = await readSnapshot(dir, 'position.json');
    const asOf = asOfOf(position, 'position.json');
    const body = typeof position.label === 'string' ? position.label : '仓位快照已就绪';
    return { ok: true, body, position, age_days: ageDays(asOf) };
  });
}
