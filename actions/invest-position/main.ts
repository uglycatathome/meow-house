import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ctx } from '@meow-house/sdk';
import { parsePosition, positionBody } from './state.js';

const DEFAULT_POSITION_PATH = 'research/invest-cat/output/public/position.json';
const DEFAULT_CHANNEL = 'invest-position';
const STALE_DAYS = 14;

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
  const params = ctx.params as { positionPath?: string; channel?: string };
  const root = await repoRoot();
  const position = parsePosition(
    JSON.parse(await readFile(path.resolve(root, params.positionPath ?? DEFAULT_POSITION_PATH), 'utf8')),
  );
  const body = positionBody(position);

  const stateText = await readOptional(
    path.resolve(root, 'research/invest-cat/output/public/market_state.json'),
  );
  if (stateText) {
    try {
      const state = JSON.parse(stateText) as { as_of?: string };
      if (state.as_of !== position.as_of) {
        await ctx.log(
          `仓位建议 ${position.as_of} 与牛熊快照 ${state.as_of ?? '缺失'} 日期不一致，请先刷新快照`,
        );
      }
    } catch {
      await ctx.log('牛熊快照解析失败，仓位建议仍按自身 as_of 发布');
    }
  }

  const age = Math.floor((Date.now() - Date.parse(`${position.as_of}T00:00:00+08:00`)) / 86_400_000);
  if (age > STALE_DAYS) {
    await ctx.log(`仓位快照已 ${age} 天未更新（截至 ${position.as_of}），请先刷新数据`);
  }

  try {
    await ctx.writeData({
      zone: 'channels',
      channel: params.channel ?? DEFAULT_CHANNEL,
      title: `仓位建议 · ${position.as_of}`,
      body,
      tags: ['invest', 'position', position.regime],
      dedupe_key: `invest-position:${position.as_of}:${position.model_version}`,
    });
  } catch (error) {
    if (!String(error).includes('重复内容')) throw error;
    await ctx.log(`仓位建议 ${position.as_of} 已发布，跳过重复写入`);
  }

  console.log(body);
  return {
    as_of: position.as_of,
    equity: position.equity,
    dividend: position.dividend,
    bond: position.bond,
    change_pp: position.change_pp,
    model_version: position.model_version,
  };
}
