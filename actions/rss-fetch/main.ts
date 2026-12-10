import { ctx, parseFeed } from '@meow-house/sdk';
import {
  cutoffFor,
  pickFeed,
  pickJsonApi,
  pickWebList,
  type Item,
} from './fetchers.js';
import { fetchText } from './http.js';

/** rss / atom：原有通道 */
async function fetchFeed(
  source: { id: string; url?: string; max_items?: number },
  cutoff: number,
): Promise<Item[]> {
  if (!source.url) throw new Error('缺少 url');
  const text = await fetchText(source.url);
  return pickFeed(parseFeed(text), cutoff, source.max_items);
}

/** 单个源这一班的表现，逐条进 run 记录 */
interface SourceStat {
  id: string;
  type: string;
  count: number;
  /** 该源本批最新一条的发布时间，没抓到就是空串 */
  newest: string;
  ms: number;
  error?: string;
}

const RAW_CHANNEL = 'news-raw';

/** 各源的时间戳格式五花八门（+08:00 / Z / 无时区），展示统一按北京时间，别让同一份表里混着两种时区 */
const SHORT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

function shortTime(value: string | undefined): string {
  if (!value) return '—';
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? value : SHORT.format(new Date(ms));
}

/**
 * 取该源本批最新一条的时间。
 *
 * 不能直接对字符串排序：rss 通道的时间五花八门（ISO、`Thu, 26 Nov 2026 07:47:19 GMT`、
 * `+0800`），按字典序排出来的「最新」是错的。统一成时间戳比，解析不了的字符串只作兜底。
 */
function newestOf(items: Item[]): string {
  let newest = '';
  let newestMs = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const value = item.publishedAt ?? '';
    if (!value) continue;
    const ms = Date.parse(value);
    if (Number.isNaN(ms)) {
      if (!newest) newest = value;
      continue;
    }
    if (ms > newestMs) {
      newestMs = ms;
      newest = value;
    }
  }
  return newest;
}

/**
 * 逐源体检表：条数 / 最新时间 / 耗时 / 失败原因。
 *
 * 只报总数时，某个源连挂一周也看不出来——`xueqiu-hot`、`ithome` 长期 0 条就是这样
 * 静默空转了大半个月（2026-11-26 发现）。这一行本身走 console.log，会进 run 记录的
 * 「标准输出」段，控制台点开那次运行就能看到是哪天哪个源出了问题。
 */
function statLine(stat: SourceStat): string {
  const tail = stat.error ? `失败: ${stat.error}` : `${stat.count} 条 · 最新 ${shortTime(stat.newest)}`;
  return `  ${stat.error ? '✗' : '·'} ${stat.id} [${stat.type}] ${tail} · ${(stat.ms / 1000).toFixed(1)}s`;
}

/** 把本班抓到的标题与链接存一份，不含正文：事后要复盘「某天某源到底抓了什么」只能靠它 */
function renderRaw(stats: SourceStat[], raw: Array<Item & { source: string }>, at: string): string {
  const total = raw.length;
  const failed = stats.filter((s) => s.error);
  const lines: string[] = [
    `## 逐源统计`,
    '',
    `${at} · 共 ${total} 条 / ${stats.length} 个源` + (failed.length ? ` · 失败 ${failed.length} 个` : ''),
    '',
    '| 源 | 类型 | 条数 | 最新 | 耗时 |',
    '| --- | --- | --- | --- | --- |',
    ...stats.map(
      (s) =>
        `| ${s.id} | ${s.type} | ${s.error ? '—' : s.count} | ${shortTime(s.newest)} | ${(s.ms / 1000).toFixed(1)}s |`,
    ),
  ];
  if (failed.length) {
    lines.push('', '### 失败原因', '', ...failed.map((s) => `- ${s.id}：${s.error}`));
  }
  lines.push('', `## 条目（${total}）`, '');
  for (const item of raw) {
    lines.push(`- [${item.title}](${item.link}) · ${item.source} · ${shortTime(item.publishedAt)}`);
  }
  return lines.join('\n');
}

export default async function run(): Promise<Item[]> {
  const params = ctx.params as { sourceChannel?: string; sourceIds?: string[]; maxAgeHours?: number };
  const sources = await ctx.getSources({ channel: params.sourceChannel, ids: params.sourceIds });
  const fallbackHours = params.maxAgeHours ?? 24;
  const items: Item[] = [];
  const stats: SourceStat[] = [];
  const raw: Array<Item & { source: string }> = [];
  const startedAt = new Date();

  for (const source of sources) {
    const t0 = Date.now();
    try {
      const cutoff = cutoffFor(source, fallbackHours);
      let got: Item[];

      if (source.type === 'web_list') {
        const listUrl = source.list_url ?? source.url;
        if (!listUrl) throw new Error('缺少 list_url');
        const html = await fetchText(listUrl, { 'user-agent': 'Mozilla/5.0' });
        got = pickWebList(html, { ...source, list_url: listUrl }, cutoff);
      } else if (source.type === 'jsonapi') {
        if (!source.url) throw new Error('缺少 url');
        const text = await fetchText(source.url, {
          'user-agent': 'Mozilla/5.0',
          ...(source.headers ?? {}),
        });
        let payload: unknown;
        try {
          payload = JSON.parse(text);
        } catch {
          throw new Error('响应不是 JSON');
        }
        got = pickJsonApi(payload, source, cutoff);
      } else {
        got = await fetchFeed(source, cutoff);
      }

      items.push(...got);
      for (const item of got) raw.push({ ...item, source: source.id });
      stats.push({
        id: source.id,
        type: source.type,
        count: got.length,
        newest: newestOf(got),
        ms: Date.now() - t0,
      });
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error);
      stats.push({
        id: source.id,
        type: source.type,
        count: 0,
        newest: '',
        ms: Date.now() - t0,
        error: message,
      });
      await ctx.log(`源 ${source.id}（${source.type}）抓取失败: ${message}`);
    }
  }

  const failed = stats.filter((s) => s.error).map((s) => s.id);
  const failedNote = failed.length ? `，失败 ${failed.length} 个（${failed.join(',')}）` : '';
  console.log(`抓取完成：${items.length} 条 / ${sources.length} 个源${failedNote}`);
  for (const stat of stats) console.log(statLine(stat));

  // 落盘失败不能拖垮整条流水线：抓取结果已经拿到，丢的只是复盘的素材。
  const at = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(startedAt);
  try {
    await ctx.writeData({
      zone: 'channels',
      channel: RAW_CHANNEL,
      title: `抓取 ${at} · ${items.length} 条 / ${stats.length} 源`,
      body: renderRaw(stats, raw, at),
      tags: ['raw', 'news'],
      extra: {
        total: items.length,
        sources: stats.map(({ id, type, count, newest, ms, error }) => ({
          id,
          type,
          count,
          newest,
          ms,
          ...(error ? { error } : {}),
        })),
        failed,
      },
    });
  } catch (error) {
    await ctx.log(`原始清单落盘失败（不影响抓取结果）: ${String(error)}`);
  }

  return items;
}
