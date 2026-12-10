import { ctx, parseJsonLoose } from '@meow-house/sdk';

interface Classified {
  title?: string;
  link?: string;
  publishedAt?: string;
  category?: string;
  summary?: string;
  why?: string;
  [key: string]: unknown;
}

/**
 * 惠民话题 + 可执行线索同时出现时，强制归 life。
 * 提示词两步判断为主，这只是兜底：11-25 之前 news-life 长期 0 条，
 * 托育补贴一类稿子被模型归成 startup（见 docs/plan-2026-11-25-news-pipeline.md 第 6 项）。
 *
 * 强主题（医保/托育/公积金…）可以靠「印发/实施方案/通知」这类正式文件线索兜住：
 * 11-23 那条「一老一小服务体系建设实施方案」被模型写成「养老托育创业政策机会」，
 * 摘要里没有任何办理词，只看动作词会漏掉。弱主题（教育/住房/补贴…）仍要求明确的
 * 办理/申领/生效/标准，避免「教育部发布留学预警通知」之类被误拉进 life。
 */
const STRONG_LIFE_TOPIC = /医保|公积金|育儿补贴|生育|托育|个税|专项附加|跨省|一老一小|养老服务|消费补贴/;
const WEAK_LIFE_TOPIC = /社保|教育|养老|住房|补贴|报销/;
const STRICT_ACTION = /办理|申领|生效|标准|细则|起施行|报销比例|发放/;
const DOC_CUE = /印发|实施方案|办法|规定|通知/;
/** 征求意见稿、小试点、过期申报：提示词明确不算 life，兜底也不能把它们拉进来。 */
const NOT_LIFE = /征求意见|意见征集|小范围试点|仅限本市|已过申报期|已截止申报/;

export function isActionableLife(item: Classified): boolean {
  const text = [item.title, item.summary, item.why].filter(Boolean).join(' ');
  if (NOT_LIFE.test(text)) return false;
  const actionable = STRICT_ACTION.test(text) || DOC_CUE.test(text);
  return (STRONG_LIFE_TOPIC.test(text) || (WEAK_LIFE_TOPIC.test(text) && STRICT_ACTION.test(text)))
    && actionable;
}

/** 把模型分类过一遍确定性规则，只升级到 life，不反向降级。 */
export function correctLifeCategory(parsed: unknown): Classified[] {
  if (!Array.isArray(parsed)) throw new Error('分类结果不是 JSON 数组');
  return parsed.map((raw) => {
    const item = raw as Classified;
    if (!item || typeof item !== 'object' || item.category === 'life') return item;
    return isActionableLife(item) ? { ...item, category: 'life' } : item;
  });
}

/**
 * 单次调用最多处理多少条。
 *
 * 11-26 17:00 班次 364 条一次性塞给模型，单次调用超过 provider 的 120s 上限，
 * 三次重试全超时，整班失败（下一轮 retries 才补上）。抬超时到 240s 只是止血：
 * 池子还在涨（加源后 450 条以上），迟早又会贴顶。
 *
 * 提示词是逐条判定的（「这条能不能用上」「这条影响面多大」），没有跨条目比较，
 * 所以切批不改变判定口径，只是把单次调用体积压到可控范围。
 * 取 50 而不是 60：每批要输出 title/link/publishedAt/category/summary/why 六个字段，
 * 50 条约 6000~7000 输出 token，240s 上限下留足余量。
 */
export const BATCH_SIZE = 50;

async function classifyOnce(system: string, payload: unknown): Promise<Classified[]> {
  const result = await ctx.callAI({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: JSON.stringify(payload ?? null) },
    ],
  });
  const parsed = parseJsonLoose(result.content);
  const corrected = correctLifeCategory(parsed);
  const rawItems = parsed as Classified[];
  const hits = corrected.filter(
    (item, index) => item.category === 'life' && rawItems[index]?.category !== 'life',
  ).length;
  if (hits > 0) console.log(`分类兜底：${hits} 条惠民政策改归 life`);
  return corrected;
}

/** 把数组切成 n 批；非数组输入原样交给模型（保持旧行为）。 */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export default async function run(): Promise<Classified[]> {
  const system = `${await ctx.prompt()}\n\n只输出 JSON，不要解释，不要代码块。`;
  const input = ctx.input;
  const items = Array.isArray(input) ? (input as Classified[]) : null;

  // 小批量、非数组：一次调用，保持原来的严格行为（解析失败就让整班失败，不静默吞掉）。
  if (!items || items.length <= BATCH_SIZE) return classifyOnce(system, input);

  const batches = chunk(items, BATCH_SIZE);
  const out: Classified[] = [];
  let failed = 0;
  let skipped = 0;

  for (const [index, batch] of batches.entries()) {
    const label = `第 ${index + 1}/${batches.length} 批`;
    try {
      const got = await classifyOnce(system, batch);
      if (got.length !== batch.length) {
        console.log(`分类分批：${label} 返回 ${got.length} 条 / 输入 ${batch.length} 条`);
      }
      out.push(...got);
    } catch (error) {
      failed += 1;
      skipped += batch.length;
      // 单批失败不拖垮整班：丢掉这一批比整班重跑划算，但必须留痕（run 记录里能查到）。
      console.log(`分类分批：${label} 失败，跳过 ${batch.length} 条：${String(error).slice(0, 120)}`);
    }
  }

  // 全批都失败说明不是体积问题，是通道坏了——抛出去让调度器按 retries 重来。
  if (failed === batches.length) {
    throw new Error(`分类全部 ${batches.length} 批失败（共 ${items.length} 条）`);
  }
  console.log(
    `分类分批：共 ${items.length} 条 / ${batches.length} 批（每批 ≤${BATCH_SIZE}），` +
      `成功 ${batches.length - failed} 批，跳过 ${skipped} 条`,
  );
  return out;
}
