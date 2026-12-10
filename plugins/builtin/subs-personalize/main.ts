import { ctx, parseJsonLoose } from '@meow-house/sdk';

interface RecentEntry { title: string; advice: string; link: string }
interface RecentDigest { date: string; items: RecentEntry[] }

interface Batch {
  username: string;
  profile: string;
  deliverer: string;
  target: string;
  channels: string[];
  recent?: RecentDigest[];
  items: Array<{
    channel: string; title: string; summary: string; why: string;
    link: string; published?: string;
    /** 初检线索：和近 N 天已发日报里的某条撞了链接或标题。只提示，判定权在主编。 */
    seenBefore?: { date: string; title: string; advice: string } | null;
  }>;
}

type Item = Batch['items'][number];

/** 硬上限：无论模型怎么选，一天最多给 3 条。 */
const MAX_PICKS = 3;

/**
 * 上下文预算（tokens）。候选池默认是全量（约 400+ 条 / 6~7 万 tokens）。
 * 超过此值**不丢条目**，只把候选表示降级为「仅标题」（见 run），保证每条都还能被主编看到。
 * 按线上 deepseek 模型上下文 ≥128k 留足余量设为 90k；若换更小上下文的模型，
 * 把它改成「模型上下文 − 输出预留（约 8k）」。
 */
const CONTEXT_BUDGET_TOKENS = 90000;

/** 粗估 tokens：中文/JSON 混排，按字符数 ÷1.5 估计（宁高勿低，避免真超上下文）。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 1.5);
}

/**
 * 标题归一化，只用于校验「模型说的序号和它说的标题是否指同一条」。
 * 老版本靠归一化标题把模型输出映射回候选，那等于让代码在一堆模糊匹配里
 * 替 AI 做决定（匹配不上就整条丢掉，2026-11-25 连空两天就是这么来的）。
 * 现在改成序号还原，这个函数不再参与任何取舍。
 */
export function normalizeTitle(text: string): string {
  return String(text)
    .replace(/[‘’“”"'`]/g, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，,。.、；;：:！!？?（）()【】「」『』[\]《》<>—–\-·…]/g, '')
    .toLowerCase();
}

/**
 * 判断标题是不是外文（CNBC / TechCrunch / 美联储新闻稿这类源）。
 *
 * 只用于「有没有漏译」的统计，**不参与取舍**：中文标题里夹英文专名（PCE、Nvidia）
 * 很常见，所以判据是「一个汉字都没有」且「有至少 3 个连续拉丁字母」。
 */
export function isForeignTitle(title: string): boolean {
  const text = String(title ?? '');
  if (/[\u4e00-\u9fff]/.test(text)) return false;
  return /[A-Za-z]{3,}/.test(text);
}

/**
 * 收敛成数组。模型除了 `{"items":[...]}` 这种形状，还会先吐一段自我对话
 * 再把 JSON 重复一遍（实测出现过），所以不能用「首个 [ 到末个 ]」去截——
 * 那样会把中间的英文捞进来，整段解析失败，当日日报直接变空。
 */
export function asPicks(parsed: unknown): Array<Record<string, unknown>> | null {
  if (Array.isArray(parsed)) return parsed as Array<Record<string, unknown>>;
  if (parsed && typeof parsed === 'object') {
    const bag = parsed as Record<string, unknown>;
    for (const key of ['items', 'picks', 'results', 'data']) {
      if (Array.isArray(bag[key])) return bag[key] as Array<Record<string, unknown>>;
    }
  }
  return null;
}

/** 按序号还原候选：越界即无效，不猜、不做模糊匹配。 */
export function resolvePick(
  picked: Record<string, unknown>,
  items: Item[],
): { item?: Item; index?: number; outOfRange?: boolean; titleMismatch?: boolean } {
  const index = Number(picked.index);
  if (!Number.isInteger(index) || index < 0 || index >= items.length) return { outOfRange: true };
  const item = items[index]!;
  const claimed = normalizeTitle(String(picked.title ?? ''));
  const actual = normalizeTitle(item.title);
  return { item, index, titleMismatch: Boolean(claimed && actual && claimed !== actual) };
}

export default async function run() {
  const batches = (ctx.input ?? []) as Batch[];
  const out = [];
  for (const batch of batches) {
    // 今天没有任何候选：不调模型，直接交给入队层发「无重要信息」。
    if (!batch.items || batch.items.length === 0) {
      await ctx.log(`个性化跳过 ${batch.username}：当天候选 0 条`);
      out.push({ ...batch, items: [] });
      continue;
    }
    try {
      // 候选带序号交给主编：它按序号挑，代码按序号还原，中间不经过任何代码判断。
      const numbered = batch.items.map((item, index) => ({ index, ...item }));
      const fullPayload = {
        profile: batch.profile ?? '',
        recent: batch.recent ?? [],
        items: numbered,
      };
      // 候选池默认是全量（~400+ 条）。超出上下文预算时**不丢条目**，只把表示降级为「仅标题」，
      // 保证每一条都还能被主编看到、被选中；日常 ~400 条在 128k 模型下走完整字段。
      let userPayload: unknown = fullPayload;
      if (estimateTokens(JSON.stringify(fullPayload)) > CONTEXT_BUDGET_TOKENS) {
        userPayload = {
          profile: batch.profile ?? '',
          recent: batch.recent ?? [],
          items: numbered.map((item) => ({
            index: item.index,
            channel: item.channel,
            title: item.title,
            published: item.published,
          })),
        };
        const line = `候选 ${batch.items.length} 条超出上下文预算，已降级为「仅标题」送主编（仍全量，不丢条目）`;
        await ctx.log(line);
        console.log(line);
      }
      const result = await ctx.callAI({
        messages: [
          { role: 'system', content: await ctx.prompt() },
          { role: 'user', content: JSON.stringify(userPayload) },
        ],
      });
      let parsed: Array<Record<string, unknown>> | null = null;
      try {
        parsed = asPicks(parseJsonLoose(result.content));
      } catch {
        parsed = null;
      }
      if (!parsed) throw new Error('模型未返回 JSON 数组');

      let noSource = 0;
      let noAdvice = 0;
      let duplicated = 0;
      let titleMismatch = 0;
      let missingZh = 0;
      let revisited = 0;
      const seenIndex = new Set<number>();
      const revisitedTitles: string[] = [];

      const items = parsed
        .flatMap((picked) => {
          const resolved = resolvePick(picked, batch.items);
          if (!resolved.item) {
            noSource += 1;
            return [];
          }
          // 同一个候选被返回两次：去重是排版问题，不是内容判断，留第一条。
          if (seenIndex.has(resolved.index!)) {
            duplicated += 1;
            return [];
          }
          seenIndex.add(resolved.index!);
          if (resolved.titleMismatch) titleMismatch += 1;

          const advice = String(picked.advice ?? '').trim();
          if (!advice) {
            noAdvice += 1;
            return [];
          }
          // 外文源（CNBC / MarketWatch / TechCrunch / 美联储…）的标题是英文，
          // 主编必须给中文版；中文源留空即可，正文回退用原文标题。
          // 只对外文原文采纳 titleZh：中文标题若被模型顺手改写，宁可显示原文，
          // 也不让「译名」冒充原标题（译名只在真的看不懂时才有价值）。
          const translated = String(picked.titleZh ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
          const foreign = isForeignTitle(resolved.item.title);
          if (foreign && !translated) missingZh += 1;
          // 撞上已发条目但主编仍然保留 —— 这是它判定「有新进展」，记下来便于回看。
          if (resolved.item.seenBefore) {
            revisited += 1;
            revisitedTitles.push(resolved.item.title);
          }
          return [{
            channel: resolved.item.channel,
            title: resolved.item.title,
            titleZh: foreign && translated !== resolved.item.title ? translated : '',
            advice,
            why: String(picked.why ?? '').trim(),
            link: resolved.item.link,
          }];
        })
        .slice(0, MAX_PICKS);

      // 只发「今天没有重要信息」时也要留下证据：没有这行日志，
      // 分不清是模型主动没选，还是被白名单丢光（11-25、11-26 连空两天就是这么来的）。
      const stats = `候选 ${batch.items.length} 条，模型返回 ${parsed.length} 条，采纳 ${items.length} 条`;
      const detail = `越界 ${noSource}、缺建议 ${noAdvice}、重复 ${duplicated}、序号与标题不符 ${titleMismatch}、漏译 ${missingZh}`;
      // ctx.log 只到 pino（容器一重建就没了），这行必须进 run 记录才能事后核对
      // 「是模型没选，还是被代码丢光」——空日报那两天就是查不到这行才绕了远路。
      if (items.length === 0 && parsed.length > 0) {
        const head = result.content.replace(/\s+/g, ' ').slice(0, 240);
        const line = `个性化 ${batch.username}：${stats}（${detail}），原始返回：${head}`;
        await ctx.log(line);
        console.log(line);
      } else {
        const line = `个性化 ${batch.username}：${stats}（${detail}）`;
        await ctx.log(line);
        console.log(line);
      }
      if (revisited > 0) {
        const line = `主编保留 ${revisited} 条曾发过的条目，判定为新进展：${revisitedTitles.join(' / ').slice(0, 200)}`;
        await ctx.log(line);
        console.log(line);
      }
      // 漏译说明提示词没被遵守，日报会显示英文原文——留痕，别让它在版面里静默出现。
      if (missingZh > 0) {
        const line = `主编有 ${missingZh} 条外文标题没给中文译文，日报将显示英文原文`;
        await ctx.log(line);
        console.log(line);
      }

      out.push({ ...batch, items });
      console.log(`个性化完成：${batch.username}，精选 ${items.length} 条`);
    } catch (error) {
      const head = String((error as Error)?.message ?? error).slice(0, 200);
      await ctx.log(`个性化失败，跳过 ${batch.username}: ${head}`);
      console.log(`个性化失败，跳过 ${batch.username}: ${head}`);
    }
  }
  return out;
}
