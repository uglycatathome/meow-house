import { ctx } from '@meow-house/sdk';

interface Item {
  channel: string; title: string; summary: string; why: string;
  link: string; created_at: string; published: string;
  /** 初检线索：这条和近 N 天已发日报里的某条撞了链接或标题。只提示，不剔除。 */
  seenBefore: { date: string; title: string; advice: string } | null;
}

interface SentEntry { date: string; title: string; advice: string; link: string }

/**
 * 订阅配置里的上限是「面板可改」的，脏值（字符串、0、负数）视为未设置，
 * 退回动作参数，别让一个空输入框把候选清空。
 */
export function positiveInt(value: unknown): number | null {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isInteger(num) && num > 0 ? num : null;
}

/** 日报的原料频道。订阅里的 channels 现在存产品 id，不再兼任内容分类。 */
const DEFAULT_SOURCE_CHANNELS = ['news-invest', 'news-startup', 'news-side', 'news-career', 'news-topic', 'news-life'];
const DIGEST_PRODUCT = 'daily-digest';

/**
 * URL 里日期早于这么多天的，直接当旧闻丢掉。
 * 部委列表页会把十几天前的公告一起列出来，抓取只看「抓到的时刻」，
 * 2026-11-26 那班就因此把 11-09 的关税公告当成当天新稿写进了补发日报。
 * 窗口取 7 天而不是 24 小时：周一要能装下周五的政策。
 *
 * 注意这是**新鲜度**闸门，不是去重：它挡的是「从没发过、但本身很旧」的稿子。
 * 「发没发过」一律由主编（AI）判定，代码不下这个结论。
 */
const STALE_DAYS = 7;

/**
 * 每个频道一次最多取多少条原始记录。服务端 list() 是「先全量排序再 slice(0,limit)」，
 * 要把 24h 窗口内的条目全部捞出来，limit 必须远大于单日归档量（实测单频道单日 < 250 条）。
 * 这**只是取数上限**，不是选稿上限：真正决定送不送主编的只有下面的时间窗与旧闻闸门。
 */
const MAX_RECORDS_PER_CHANNEL = 1000;

const URL_DATE_PATTERNS = [
  /t(20\d{2})(\d{2})(\d{2})_/, // 财政部式 t20261109_4004260.htm
  /(20\d{2})[-/](\d{2})[-/](\d{2})/, // 2026-11-09 / 2026/11/09
  /(20\d{2})\/(\d{2})-(\d{2})/, // 中新网式 2026/11-25
];

/** 从链接里抠发布日期；抠不出来返回 null（宁可保留也不误杀）。 */
export function linkDate(link: string): number | null {
  for (const pattern of URL_DATE_PATTERNS) {
    const matched = pattern.exec(link);
    if (!matched) continue;
    const stamp = Date.UTC(Number(matched[1]), Number(matched[2]) - 1, Number(matched[3]));
    if (Number.isFinite(stamp)) return stamp;
  }
  return null;
}

export function isStaleLink(link: string, cutoff: number): boolean {
  const stamp = linkDate(link);
  return stamp !== null && stamp < cutoff;
}

/**
 * 跨天去重的归一化，与 dedupe / subs-personalize 保持同一口径：
 * 链接只差协议/www/尾标点、标题只差标点空格，都算「疑似同一条」。
 * 这里只用来打 `seenBefore` 标记，最终算不算重复由 AI 判断。
 */
export function normalizeLink(link: string): string {
  return String(link ?? '')
    .trim()
    .replace(/[)\]）。，,.;；\s]+$/, '')
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '');
}

export function normalizeTitle(text: string): string {
  return String(text ?? '')
    .replace(/[‘’“”"'`]/g, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，,。.、；;：:！!？?（）()【】「」『』[\]《》<>—–\-·…]/g, '')
    .toLowerCase();
}

/**
 * 只有真正的日报该参与跨天去重。健康提醒（`health-`）、投资周报（`-weekly`）、
 * 空日报都不含资讯，却会占用 `limit` 名额，把更早的日报挤出 7 天窗口。
 */
export function isDigestEntry(entry: { id: string; itemCount: number }): boolean {
  if (entry.itemCount <= 0) return false;
  if (entry.id.startsWith('health-')) return false;
  if (/-weekly$/.test(entry.id)) return false;
  return true;
}

/**
 * 把已发日报正文拆成条目明细交给 AI。渲染格式见 sdk/digest.ts：
 *   ### 1. 一句话建议
 *   「标题」（分类）
 *   为什么：...
 *   [原文](链接)
 *
 * 之前只把整篇压成一段摘要文本，链接全丢了，AI 没法做精确比对，
 * 只能靠语义猜——而代码又按链接/标题硬剔。现在给结构化明细，判定权归 AI。
 */
export function parseDigestItems(markdown: string, date: string): SentEntry[] {
  const entries: SentEntry[] = [];
  for (const block of markdown.split(/^###\s+/m).slice(1)) {
    const advice = (block.split('\n')[0] ?? '').replace(/^\d+[.、]\s*/, '').trim();
    const title = /「([^」]+)」/.exec(block)?.[1]?.trim() ?? '';
    const link = /\]\((https?:\/\/[^\s)]+)\)/.exec(block)?.[1]?.trim() ?? '';
    if (!title && !link) continue;
    entries.push({ date, title, advice, link });
  }
  return entries;
}

export default async function run() {
  const params = ctx.params as {
    lookbackHours?: number; maxItemsPerChannel?: number; maxItemsTotal?: number;
    historyDays?: number; sourceChannels?: string[];
  };
  const lookback = (params.lookbackHours ?? 24) * 3600 * 1000;
  const cutoff = Date.now() - lookback;
  const historyDays = params.historyDays ?? 7;
  const sourceChannels = params.sourceChannels?.length ? params.sourceChannels : DEFAULT_SOURCE_CHANNELS;
  const subs = (await ctx.subscriptions()) as Array<{
    username: string; profile?: string; deliverer: string; target: string; channels: string[];
    maxItemsPerChannel?: number; maxItemsTotal?: number;
  }>;

  // 候选上限的语义（2026-12-08 定）：**0 / 空 / 负数 = 不限**，默认就是把时间窗内
  // 去重归档后的全部条目送主编。2026-12-03 的 8→20 只是放大名额，没改「每类按
  // created_at 取最新 N 条」的口径——12-08 政治局会议稿就是这样被同批晚写几百毫秒的
  // 稿子挤出前 5、主编根本没看到，当日空报。现在只保留一个可选「安全阀」：
  // 订阅里显式给了正数才按它截（应急用），否则一律不限。
  const batches = [];
  for (const sub of subs) {
    // 只给订了日报的人备料；没订日报的人这一轮跳过。
    if (!sub.channels.includes(DIGEST_PRODUCT)) continue;

    // 0 / 空 / 负数 = 不限。订阅没设才看动作参数，动作参数也没设就不限（null）。
    const maxTotal = positiveInt(sub.maxItemsTotal) ?? positiveInt(params.maxItemsTotal) ?? null;
    const perChannel = positiveInt(sub.maxItemsPerChannel) ?? positiveInt(params.maxItemsPerChannel) ?? null;

    let sent: Array<{ id: string; at: string; itemCount: number; markdown: string }> = [];
    try {
      // limit 给足：7 天内可能还有健康提醒、周报、补发版，默认 10 会把更早的日报截掉。
      sent = await ctx.sentDigests(sub.username, { days: historyDays, limit: 30 });
    } catch (error) {
      await ctx.log(`读取已发送存档失败，本次无法给主编提供跨天去重依据 ${sub.username}: ${String(error)}`);
    }

    const digests = sent.filter(isDigestEntry);
    const sentEntries: SentEntry[] = [];
    let unparsed = 0;
    for (const digest of digests) {
      const date = digest.at.slice(0, 10) || digest.id.slice(0, 10);
      const entries = parseDigestItems(digest.markdown, date);
      if (entries.length === 0) {
        unparsed += 1;
        continue;
      }
      sentEntries.push(...entries);
    }
    if (unparsed > 0) {
      // 解析不出条目等于让 AI 少看到了东西，得能查出来，否则去重会静默变弱。
      await ctx.log(`有 ${unparsed} 封已发日报解析不出条目，本次跨天去重依据不完整（${sub.username}）`);
    }

    const sentLinks = new Map<string, SentEntry>();
    const sentTitles = new Map<string, SentEntry>();
    for (const entry of sentEntries) {
      const linkKey = normalizeLink(entry.link);
      if (linkKey && !sentLinks.has(linkKey)) sentLinks.set(linkKey, entry);
      const titleKey = normalizeTitle(entry.title);
      if (titleKey && !sentTitles.has(titleKey)) sentTitles.set(titleKey, entry);
    }

    const staleCutoff = Date.now() - STALE_DAYS * 86400000;
    let staleDropped = 0;
    let hinted = 0;
    const pools: Item[][] = [];
    for (const channel of sourceChannels) {
      const records = await ctx.readData({ channel, limit: MAX_RECORDS_PER_CHANNEL });
      // 只有「取满了、且取到的最旧一条仍在时间窗内」才说明窗口里还有更早的没捞到；
      // 否则只是历史累计超过取数上限，窗口本身是完整的，不用报警（避免每天误报）。
      if (records.length >= MAX_RECORDS_PER_CHANNEL) {
        const oldestTs = Date.parse(String(records[records.length - 1]?.created_at));
        if (Number.isFinite(oldestTs) && oldestTs >= cutoff) {
          await ctx.log(`频道 ${channel} 取数达到上限 ${MAX_RECORDS_PER_CHANNEL} 条且最旧一条仍在窗口内，窗口里可能还有更早条目没捞到（这是取数上限，不是按时间淘汰）`);
        }
      }
      const fresh = records
        .filter((r) => Date.parse(String(r.created_at)) >= cutoff)
        .flatMap((r) => {
          const link = String(r.source_url ?? '');
          const title = String(r.body).split('\n')[0]?.replace(/^#+\s*/, '') ?? '';
          if (isStaleLink(link, staleCutoff)) {
            staleDropped += 1;
            return [];
          }
          // 撞上已发条目**不剔除**：是否真的重复（同一件事换了来源、还是新进展）
          // 由主编判断，这里只把「和哪天发过的哪条撞了」摆到它面前。
          const linkKey = normalizeLink(link);
          const titleKey = normalizeTitle(title);
          const hit = (linkKey && sentLinks.get(linkKey)) || (titleKey && sentTitles.get(titleKey)) || null;
          if (hit) hinted += 1;
          const stamp = linkDate(link);
          return [{
            channel,
            title,
            summary: String(r.body).split('\n').filter(Boolean).slice(1, 2)[0] ?? '',
            why: String(r.body).split('### 为什么重要')[1]?.trim() ?? '',
            link,
            created_at: String(r.created_at),
            // 让主编自己看到「这条是哪天的事」：链接里抠得出来就用它，
            // 抠不出来退回抓到的时间，不要留空让模型猜。
            published: stamp !== null
              ? new Date(stamp).toISOString().slice(0, 10)
              : String(r.created_at).slice(0, 10),
            seenBefore: hit ? { date: hit.date, title: hit.title, advice: hit.advice } : null,
          }];
        })
        .slice(0, perChannel ?? Infinity);
      pools.push(fresh);
    }
    if (staleDropped > 0) {
      await ctx.log(`丢弃 ${staleDropped} 条旧闻：链接日期早于 ${STALE_DAYS} 天（${sub.username}）`);
    }
    if (hinted > 0) {
      await ctx.log(
        `初检提示：${hinted} 条候选在近 ${historyDays} 天已发日报里出现过，已标注 seenBefore 交给主编判定（${sub.username}）`,
      );
    }

    // 把六类候选拼成一个池子。默认 maxTotal 为 null（不限）→ 窗口内全部条目都送主编，
    // 不再按 created_at 取「每类最新 N 条」，也就没有「同批晚写几百毫秒就被顶出去」。
    // 只有订阅/动作显式给了正数（安全阀）时才按轮转截断——轮转只为均衡各类、不是时间先后。
    const totalBeforeCap = pools.reduce((sum, pool) => sum + pool.length, 0);
    const picked: Item[] = [];
    for (let round = 0; maxTotal === null || picked.length < maxTotal; round += 1) {
      let added = false;
      for (const pool of pools) {
        if (maxTotal !== null && picked.length >= maxTotal) break;
        if (round < pool.length) {
          picked.push(pool[round]);
          added = true;
        }
      }
      if (!added) break;
    }
    const perChannelCount = sourceChannels.map((channel, i) => `${channel} ${pools[i]?.length ?? 0}`).join(' / ');
    await ctx.log(
      `候选池 ${sub.username}：六类共 ${totalBeforeCap} 条（${perChannelCount}），入选 ${picked.length} 条` +
        `${maxTotal === null ? '（不限，全量送主编）' : `（安全阀上限 ${maxTotal}）`}`,
    );

    // 即使今天没有候选也保留空批次：主编会据此发一条「今天没有重要信息」，
    // 而不是让订阅者以为服务挂了。
    batches.push({
      ...sub,
      profile: sub.profile ?? '',
      // 给主编的是条目级明细（日期 + 标题 + 当时的建议 + 链接），
      // 它才能判断「这条是不是发过」「发过的那条和这条是不是同一件事」。
      recent: digests
        .map((digest) => {
          const date = digest.at.slice(0, 10) || digest.id.slice(0, 10);
          return { date, items: parseDigestItems(digest.markdown, date) };
        })
        .filter((entry) => entry.items.length > 0),
      items: picked,
    });
  }
  console.log(`收集完成：${batches.length} 个订阅有待发内容`);
  return batches;
}
