import { ctx, parseJsonLoose } from '@meow-house/sdk';

interface Item {
  title: string;
  link: string;
  publishedAt: string;
  [key: string]: unknown;
}

export const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** 链接归一化：协议、www、末尾标点都不算差异（与 subs-collect/subs-personalize 同一口径）。 */
export function normalizeLink(link: string): string {
  return String(link ?? '')
    .trim()
    .replace(/[)\]）。，,.;；\s]+$/, '')
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '');
}

/**
 * 模型偶尔把「只输出 JSON 数组」听成 `{"items":[...]}`。
 * parseJsonLoose 会按最先出现的括号解析，所以这里还得再收一次形状。
 */
export function asItems(parsed: unknown): Item[] | null {
  if (Array.isArray(parsed)) return parsed as Item[];
  if (parsed && typeof parsed === 'object') {
    const bag = parsed as Record<string, unknown>;
    for (const key of ['items', 'articles', 'results', 'data']) {
      if (Array.isArray(bag[key])) return bag[key] as Item[];
    }
  }
  return null;
}

/**
 * 初检：只合并「一字不差的同一份内容」——同一链接，或归一化后完全相同的标题。
 * 这一步是纯搬运，不做任何语义判断，目的只是别把同一份内容的多个副本重复喂给模型。
 * **是否同一事件、该保留哪一条，全部由 AI 裁决**，代码不再自行决定。
 */
export function collapseExactCopies(input: Item[]): { items: Item[]; collapsed: number } {
  const seen = new Set<string>();
  const items: Item[] = [];
  let collapsed = 0;
  for (const item of input) {
    const linkKey = normalizeLink(item.link);
    const titleKey = normalize(item.title);
    if ((linkKey && seen.has(linkKey)) || (titleKey && seen.has(titleKey))) {
      collapsed += 1;
      continue;
    }
    if (linkKey) seen.add(linkKey);
    if (titleKey) seen.add(titleKey);
    items.push(item);
  }
  return { items, collapsed };
}

export interface Verdict {
  keep: number[];
  merged: Array<{ keep: number; drops: number[]; why: string }>;
}

/**
 * AI 用「序号」裁决，代码只认序号。
 *
 * 之前是让模型回抄标题、再按标题模糊匹配回原文：模型改个标点就匹配不上，
 * 匹配不上时又由代码兜底——等于去重结论落到了代码手里。改成序号后，
 * 模型指哪条就是哪条，代码只负责 序号 → 原对象 的还原，无法替它做判断。
 */
export function parseVerdict(parsed: unknown, size: number): Verdict | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const bag = parsed as Record<string, unknown>;
  const rawKeep = bag.keep ?? bag.items ?? bag.kept;
  if (!Array.isArray(rawKeep)) return null;

  const keep: number[] = [];
  for (const value of rawKeep) {
    const index = Number(value);
    if (!Number.isInteger(index) || index < 0 || index >= size) continue;
    if (!keep.includes(index)) keep.push(index);
  }
  // 一条都不留＝要么模型认为全重复（初检后不可能），要么输出不可用。
  // 两种都视为「没拿到可信裁决」，交给调用方 fail-open，而不是照空执行。
  if (keep.length === 0) return null;

  const merged: Verdict['merged'] = [];
  if (Array.isArray(bag.merged)) {
    for (const entry of bag.merged) {
      if (!entry || typeof entry !== 'object') continue;
      const group = entry as Record<string, unknown>;
      const keepIndex = Number(group.keep);
      if (!Number.isInteger(keepIndex) || keepIndex < 0 || keepIndex >= size) continue;
      const drops = Array.isArray(group.drops)
        ? group.drops.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < size)
        : [];
      merged.push({ keep: keepIndex, drops, why: String(group.why ?? '').trim() });
    }
  }
  return { keep, merged };
}

export default async function run(): Promise<Item[]> {
  // 上游去噪动作已负责把模型输出收敛成数组；这里再兜一层，避免任何一步吐出
  // {"items":[...]} 就把整只猫绊倒（2026-11-25 17:00 踩过，报 input is not iterable）。
  const input = asItems(ctx.input) ?? [];

  const { items: candidates, collapsed } = collapseExactCopies(input);
  if (collapsed > 0) {
    // 走 console.log 而不是 ctx.log：前者进 `data/runs/<agent>/<runId>.md`
    // （data 是挂载卷，容器重建也在），后者只到 pino，部署一次就没了。
    // 裁决结果要能事后复盘，所以这条必须持久。
    console.log(`去重初检：合并 ${collapsed} 条完全同源副本，进入 AI 判定 ${candidates.length} 条`);
  }

  const semantic = (ctx.params as { semantic?: boolean } | undefined)?.semantic ?? true;
  if (!semantic || candidates.length < 2) return candidates;

  // 带上序号：模型按序号裁决，代码按序号还原，中间不需要任何模糊匹配。
  const numbered = candidates.map((item, index) => ({ index, ...item }));

  let content = '';
  try {
    const result = await ctx.callAI({
      messages: [
        { role: 'system', content: await ctx.prompt() },
        { role: 'user', content: JSON.stringify({ items: numbered }) },
      ],
    });
    content = result.content;
  } catch (error) {
    // 代码永远不替 AI 下「哪条重复」的结论。判定拿不到就原样下传（fail-open），
    // 并把这件事记进日志，而不是悄悄用规则凑一个结果交差。
    // 注意：`ctx.log` 只落容器 stdout（pino），**不进 `data/logs/*.jsonl`，
    // 健康提醒不会看到这一行**，排查要 `docker compose logs app | grep AI去重`。
    const reason = String((error as Error)?.message ?? error);
    const line = `AI 去重判定不可用（调用失败：${reason}），本班不去重，直接下传 ${candidates.length} 条`;
    await ctx.log(line);
    console.log(line);
    return candidates;
  }

  let verdict: Verdict | null = null;
  try {
    verdict = parseVerdict(parseJsonLoose(content), candidates.length);
  } catch {
    verdict = null;
  }
  if (!verdict) {
    const head = content.replace(/\s+/g, ' ').slice(0, 200);
    const line = `AI 去重判定不可用（返回不是合法裁决），本班不去重，直接下传 ${candidates.length} 条：${head}`;
    await ctx.log(line);
    console.log(line);
    return candidates;
  }

  const kept = verdict.keep.map((index) => candidates[index]!);
  const groups = verdict.merged.filter((group) => group.drops.length > 0);
  const mergedText = groups
    .map((group) => `${group.drops.join('/')}→${group.keep}${group.why ? `（${group.why}）` : ''}`)
    .join('，');

  // 模型可能只说「保留这几条」而不交代合并关系。差额记出来，
  // 免得「AI 判定」和「日志能解释的部分」对不上时无从排查。
  const explained = new Set(groups.flatMap((group) => group.drops));
  const unexplained = candidates.length - kept.length - explained.size;

  const line = `AI 去重：输入 ${candidates.length} 条，保留 ${kept.length} 条`
    + `${mergedText ? `，合并 ${mergedText}` : ''}`
    + `${unexplained > 0 ? `，另有 ${unexplained} 条未说明合并关系` : ''}`;
  await ctx.log(line);
  console.log(line);
  return kept;
}
