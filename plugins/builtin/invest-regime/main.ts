import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ctx } from '@meow-house/sdk';
import {
  parsePublicState,
  parseTemperature,
  publicLine,
  selectPublicBody,
  snapshotAgeDays,
  type PublicTemperature,
} from './state.js';

const DEFAULT_STATE_PATH = 'research/invest-cat/output/public/market_state.json';
const TEMPERATURE_PATH = 'research/invest-cat/output/public/temperature.json';
const REPORT_CONTEXT = 'research/invest-cat/output/public/weekly_context.json';
const REPORT_TEXT = 'research/invest-cat/output/public/weekly_report.txt';
const DEFAULT_CHANNEL = 'invest-weekly';
const STALE_DAYS = 10;

/** action 子进程的 cwd 是 agents/<id>，向上找到含 package.json 的仓库根。 */
async function repoRoot(): Promise<string> {
  let dir = process.cwd();
  for (let depth = 0; depth < 6; depth += 1) {
    try {
      await access(path.join(dir, 'package.json'));
      return dir;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return process.cwd();
}

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

export default async function run() {
  const params = ctx.params as { statePath?: string; channel?: string };
  const root = await repoRoot();
  const state = parsePublicState(
    JSON.parse(await readFile(path.resolve(root, params.statePath ?? DEFAULT_STATE_PATH), 'utf8')),
  );
  const line = publicLine(state);

  const [contextText, reportText, temperatureText] = await Promise.all([
    readOptional(path.resolve(root, REPORT_CONTEXT)),
    readOptional(path.resolve(root, REPORT_TEXT)),
    readOptional(path.resolve(root, TEMPERATURE_PATH)),
  ]);
  let context: unknown = null;
  if (contextText) {
    try {
      context = JSON.parse(contextText);
    } catch {
      context = null;
    }
  }
  let temperature: PublicTemperature | null = null;
  if (temperatureText) {
    try {
      temperature = parseTemperature(JSON.parse(temperatureText));
    } catch (error) {
      await ctx.log(`温度快照解析失败，本次只发布牛熊结论：${String(error)}`);
    }
  }

  const { body, source } = selectPublicBody(state, context, reportText, temperature);
  if (source === 'line' && reportText) {
    await ctx.log(`周报正文与快照日期不一致，本次发布日更结论（${temperature?.as_of ?? state.as_of}）`);
  }

  const asOf = temperature?.as_of ?? state.as_of;
  const age = snapshotAgeDays(asOf);
  if (age > STALE_DAYS) {
    await ctx.log(`快照已 ${age} 天未更新（截至 ${asOf}），请先刷新数据`);
  }

  try {
    await ctx.writeData({
      zone: 'channels',
      channel: params.channel ?? DEFAULT_CHANNEL,
      title: source === 'report' ? '投资猫周报 · 市场位置与仓位' : '投资猫日更 · 牛熊与位置温度',
      body,
      tags: ['invest', 'market-state', ...(temperature ? ['temperature'] : []), ...(source === 'report' ? ['weekly-report'] : [])],
      dedupe_key: `market-state:${asOf}:${source}`,
    });
  } catch (error) {
    if (!String(error).includes('重复内容')) throw error;
    await ctx.log(`市场环境 ${asOf} 已发布，跳过重复写入`);
  }

  console.log(body);
  return {
    as_of: state.as_of,
    label: state.label,
    line,
    source,
    temperature: temperature?.temperature ?? null,
    zone: temperature?.zone ?? null,
  };
}
