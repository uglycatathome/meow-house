import { ctx, parseJsonLoose } from '@meow-house/sdk';

interface Item {
  title?: string;
  link?: string;
  publishedAt?: string;
  [key: string]: unknown;
}

/**
 * 模型偶尔把「只输出 JSON 数组」听成 `{"items":[...]}`（2026-11-25 17:00 那班就是这样，
 * 直接把对象传给 dedupe，报 `input is not iterable`，整只猫失败）。
 * 在这里把输出收敛成数组，后面的 dedupe / classify 才能只处理一种形状。
 */
export function normalizeItems(parsed: unknown): Item[] {
  if (Array.isArray(parsed)) return parsed as Item[];
  if (parsed && typeof parsed === 'object') {
    const bag = parsed as Record<string, unknown>;
    for (const key of ['items', 'articles', 'results', 'data']) {
      if (Array.isArray(bag[key])) return bag[key] as Item[];
    }
  }
  throw new Error('去噪结果不是 JSON 数组');
}

/**
 * 单次调用最多处理多少条。
 *
 * 2026-12-02 17:00 班：439 条一次性塞给模型，去噪跑了 301 秒后报 `fetch failed`，
 * 整只猫失败（dedupe/classify 全部 pending）。301 秒不是巧合：
 * provider 侧 240s 超时后开始重试，而 action→服务器的内部请求受 undici 默认 300s
 * headers 超时约束，客户端先一步放弃，错误被包成一句没有信息量的 `fetch failed`。
 * 池子只会继续涨（加源后已到 478 条），不分批就是每天定时炸一次。
 *
 * 去噪提示词是逐条判定的（广告/标题党/模板化），没有跨条目比较，
 * 所以切批不改变判定口径，只是把单次调用体积压到可控范围。
 * 与 classify 取同一个 50：6000~7000 输入 token 一批，单批约 35s，
 * 439 条 = 9 批串行约 5 分钟，远在 provider 240s 与 agent 1800s 两个上限之内。
 */
export const BATCH_SIZE = 50;

/** 把数组切成 n 批；非数组输入原样交给模型（保持旧行为）。 */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function denoiseOnce(system: string, payload: unknown): Promise<Item[]> {
  const result = await ctx.callAI({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: JSON.stringify(payload ?? null) },
    ],
  });
  return normalizeItems(parseJsonLoose(result.content));
}

export default async function run(): Promise<Item[]> {
  const system = `${await ctx.prompt()}\n\n只输出 JSON，不要解释，不要代码块。`;
  const input = ctx.input;
  const items = Array.isArray(input) ? (input as Item[]) : null;

  // 小批量、非数组：一次调用，保持原来的严格行为（解析失败就让整班失败，不静默吞掉）。
  if (!items || items.length <= BATCH_SIZE) {
    const kept = await denoiseOnce(system, input);
    if (kept.length === 0) console.log('去噪后没有候选条目');
    return kept;
  }

  const batches = chunk(items, BATCH_SIZE);
  const out: Item[] = [];
  let failed = 0;
  let passedThrough = 0;

  for (const [index, batch] of batches.entries()) {
    const label = `第 ${index + 1}/${batches.length} 批`;
    try {
      const kept = await denoiseOnce(system, batch);
      if (kept.length > batch.length) {
        // 模型多吐了条目（重复输出或串批），超出的部分没法核对来源，按本批条数截断。
        console.log(`去噪分批：${label} 返回 ${kept.length} 条 / 输入 ${batch.length} 条，已截断`);
      }
      out.push(...kept.slice(0, batch.length));
    } catch (error) {
      // 去噪失败**不丢批**：丢一批等于丢 50 条新闻，而噪声还能被下游分类/精选剔除；
      // 这个仓的既定原则是「宁可放过噪声，不可丢料」（dedupe 不可用时也是 fail-open）。
      failed += 1;
      passedThrough += batch.length;
      out.push(...batch);
      console.log(`去噪分批：${label} 失败，原样放行 ${batch.length} 条：${String(error).slice(0, 120)}`);
    }
  }

  // 全批都失败说明不是体积问题，是通道坏了——抛出去让调度器按 retries 重来。
  if (failed === batches.length) {
    throw new Error(`去噪全部 ${batches.length} 批失败（共 ${items.length} 条）`);
  }
  console.log(
    `去噪分批：共 ${items.length} 条 / ${batches.length} 批（每批 ≤${BATCH_SIZE}），` +
      `成功 ${batches.length - failed} 批、原样放行 ${passedThrough} 条，保留 ${out.length} 条`,
  );
  return out;
}
