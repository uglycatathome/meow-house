import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { HousePaths } from '../paths.js';

/**
 * 公开快照位于仓库根的固定目录（研究产物**不进仓**，运行时挂卷）。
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

/** 快照里的展示字段一律「有就用、没有就降级」，缺一个数不该让整块电视黑屏。 */
function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 日更正文：市场环境一行 + 温度一行 + 免责一行（与投资猫推给订阅者的口径一致）。
 *
 * 内核不 import 插件的 `state.ts`（不能依赖某个猫的实现），但快照字段是公开契约：
 * 缺数字时退成短句，保证「有快照就有字」，不会因为少一个字段整屏空掉。
 */
export function dailyBody(market: Record<string, unknown>, temperature: Record<string, unknown>): string {
  const marketAsOf = asOfOf(market, 'market_state.json');
  const temperatureAsOf = asOfOf(temperature, 'temperature.json');

  const marketLine = `市场环境：${text(market.label) || '未知'}（截至 ${marketAsOf}）`;

  const tempLabel = text(temperature.label);
  const temp = num(temperature.temperature);
  let temperatureLine: string;
  if (temp === null) {
    temperatureLine = `当前温度：${tempLabel || '未知'}（截至 ${temperatureAsOf}）`;
  } else {
    const parts = [`当前温度 ${temp.toFixed(1)}`];
    if (tempLabel) parts.push(`挡位 ${tempLabel}`);
    const percentile = num(temperature.position_percentile);
    if (percentile !== null) parts.push(`高于历史上 ${Math.round(percentile)}% 的交易日`);
    const median = num(temperature.median_temp);
    const medianNote = median !== null ? `（历史中位温度 ${median.toFixed(1)}）` : '';
    temperatureLine = `${parts.join('，')}${medianNote}，截至 ${temperatureAsOf}`;
  }

  return `${marketLine}\n${temperatureLine}\n温度只描述当前位置，不预测见顶或见底。`;
}

/** 仓位一行：优先用快照自己带的 label，没有就按三档配比拼一句。 */
export function positionBody(position: Record<string, unknown>, asOf: string): string {
  const label = text(position.label);
  if (label) return label;
  const equity = num(position.equity);
  const dividend = num(position.dividend);
  const bond = num(position.bond);
  if (equity === null || dividend === null || bond === null) return '仓位快照已就绪';
  return `仓位建议（截至 ${asOf}）：权益 ${equity}% · 红利 ${dividend}% · 债券 ${bond}%`;
}

/**
 * 客厅电视的数据源。
 *
 * 只做「读快照 + 校验 as_of + 拼给人看的几行」——不 import 任何插件代码。
 */
export function registerInvestRoutes(app: FastifyInstance, deps: { paths: HousePaths }): void {
  const dir = path.join(deps.paths.root, INVEST_PUBLIC_DIR);

  app.get('/api/invest/daily', async () => {
    const market = await readSnapshot(dir, 'market_state.json');
    const temperature = await readSnapshot(dir, 'temperature.json');
    const marketAsOf = asOfOf(market, 'market_state.json');
    const temperatureAsOf = asOfOf(temperature, 'temperature.json');

    return {
      ok: true,
      body: dailyBody(market, temperature),
      market_as_of: marketAsOf,
      temperature_as_of: temperatureAsOf,
      temperature_age_days: ageDays(temperatureAsOf),
    };
  });

  app.get('/api/invest/position', async () => {
    const position = await readSnapshot(dir, 'position.json');
    const asOf = asOfOf(position, 'position.json');
    return { ok: true, body: positionBody(position, asOf), position, age_days: ageDays(asOf) };
  });
}
