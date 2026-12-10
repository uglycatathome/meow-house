/**
 * web_list / jsonapi 两条通道的解析部分。
 * 刻意做成「只吃文本、只吐条目」的纯函数：正则和日期窗口是最容易写错的地方，
 * 拆出来就能脱离网络做单测。抓取动作本身在 main.ts。
 */

export interface Item {
  title: string;
  link: string;
  publishedAt: string;
}

/** 事务性条目：研究所/部委列表页混着征稿、招聘、会议通知，抓进新闻池只会污染 */
export const LIST_EXCLUDE = [
  '征稿', '招聘', '招标', '采购公告', '采购项目', '采购意向', '讣告', '公示',
  '会议通知', '讲座', '研讨会', '报名', '启事', '课题申报', '申报通知',
  // 部委「新闻发布」栏目混着党组会议稿（2026-11-25 接发改委 xwfb 时加的）：
  // 党务动态对订阅者没有决策价值，还会把真政策挤掉。
  '党组', '党委', '党建', '巡视', '主题教育', '党史学习教育', '纪检监察', '党支部',
];

/** 列表标题常带日期括注，如「…… [2026-10-09]」 */
const TITLE_DATE_TAIL = /\s*[\[（(]?\d{4}[-/.]\d{1,2}[-/.]\d{1,2}[\]）)]?\s*$/;

/** 没配 link_pattern 时的兜底：常见的 tYYYYMMDD_xxx 形式 */
const DEFAULT_URL_DATE_RE = /t(20\d{2})(\d{2})(\d{2})_\d+/;

const DAY_MS = 86400000;

/**
 * 未来时间容差：源和我们的时钟差几分钟很正常，超过这个跨度才认为它标错了时区。
 * （infoq-cn 把北京时间标成 GMT，整批条目晚 8 小时，2026-11-26 实测。）
 */
const FUTURE_TOLERANCE_MS = 3600 * 1000;

export function cutoffFor(
  source: { max_age_days?: number },
  fallbackHours: number,
  now = Date.now(),
): number {
  const days = source.max_age_days;
  const hours = days && days > 0 ? days * 24 : fallbackHours;
  return now - hours * 3600 * 1000;
}

export function cleanText(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractAnchors(html: string): Array<{ title: string; href: string }> {
  const anchors: Array<{ title: string; href: string }> = [];
  const re = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m = re.exec(html);
  while (m) {
    anchors.push({ href: m[1] ?? '', title: cleanText(m[2] ?? '') });
    m = re.exec(html);
  }
  return anchors;
}

/**
 * web_list：只认 URL 里内嵌日期的链接，以 URL 日期为时效依据——
 * 页面上的日期常来自父容器，实测不可靠（一条 10-20 的文章所在容器显示 9-07）。
 */
export function pickWebList(
  html: string,
  source: {
    list_url?: string;
    url?: string;
    link_pattern?: string;
    title_include?: string[];
    max_items?: number;
  },
  cutoff: number,
): Item[] {
  const listUrl = source.list_url ?? source.url;
  if (!listUrl) throw new Error('缺少 list_url');
  const pattern = new RegExp(source.link_pattern ?? DEFAULT_URL_DATE_RE.source);
  const titleInclude = source.title_include ?? [];
  const maxItems = source.max_items ?? 5;

  const out: Array<Item & { ts: number }> = [];
  const seen = new Set<string>();
  for (const anchor of extractAnchors(html)) {
    const title = anchor.title.replace(TITLE_DATE_TAIL, '').trim();
    const href = anchor.href;
    if (title.length < 8 || !href || href.startsWith('#') || href.startsWith('javascript:')) continue;
    if (LIST_EXCLUDE.some((word) => title.includes(word))) continue;
    if (titleInclude.length && !titleInclude.some((word) => title.includes(word))) continue;

    let absolute: string;
    try {
      absolute = new URL(href, listUrl).toString();
    } catch {
      continue;
    }
    if (absolute.includes('mp.weixin.qq.com')) continue;

    // 每组匹配都要重新 lastIndex，避免带 g 的正则在循环里跳位
    const matched = pattern.exec(absolute);
    if (!matched || matched.length < 4) continue;
    const year = Number(matched[1]);
    const month = Number(matched[2]);
    const day = Number(matched[3]);
    const stamp = Date.UTC(year, month - 1, day);
    if (!Number.isFinite(stamp) || Number.isNaN(stamp)) continue;
    if (stamp < cutoff) continue;
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    out.push({ title, link: absolute, publishedAt: new Date(stamp).toISOString(), ts: stamp });
  }

  out.sort((a, b) => b.ts - a.ts);
  return out.slice(0, maxItems).map((row) => ({
    title: row.title,
    link: row.link,
    publishedAt: row.publishedAt,
  }));
}

/** gov.cn 的 pubtime 是毫秒时间戳；同时容忍秒级与空值 */
export function parseMsField(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '' || raw === 0 || raw === '0') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value > 1e11 ? value : value * 1000;
}

function resolvePath(payload: unknown, dotPath: string): unknown {
  let node: unknown = payload;
  for (const key of dotPath.split('.')) {
    node = node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined;
  }
  return node;
}

/**
 * jsonapi：官方结构化检索接口（如中国政府网政策文件库）。
 * 发布机构并入标题：部门文件的标题常只有文号、没有部委名，
 * 不补这一截，分类器判断不出这是哪一级的文件。
 *
 * 字段名可配（title_field / url_field / time_field / org_field）：各家接口各叫各的，
 * 同花顺是 ctime（秒）、华尔街见闻是 uri + display_time，硬编码字段名等于只能接 gov.cn 一家。
 */
export function pickJsonApi(
  payload: unknown,
  source: {
    items_path?: string;
    max_items?: number;
    title_field?: string;
    url_field?: string;
    time_field?: string;
    org_field?: string;
  },
  cutoff: number,
): Item[] {
  const rows = resolvePath(payload, source.items_path ?? 'searchVO.listVO');
  if (!Array.isArray(rows)) return [];
  const maxItems = source.max_items ?? 10;
  const titleField = source.title_field ?? 'title';
  const urlField = source.url_field ?? 'url';
  const timeField = source.time_field ?? 'pubtime';
  const orgField = source.org_field ?? 'puborg';

  const out: Item[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const title = String(record[titleField] ?? '').replace(/\s+/g, ' ').trim();
    if (title.length < 8) continue;

    const published = parseMsField(record[timeField]);
    if (published !== null && published < cutoff) continue;

    const link = String(record[urlField] ?? '').trim();
    if (!link) continue;
    const org = String(record[orgField] ?? '').replace(/\s+/g, ' ').trim();
    out.push({
      title: org && !title.includes(org) ? `${title}（${org}）` : title,
      link,
      publishedAt: published === null ? '' : new Date(published).toISOString(),
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * rss / atom 通道的窗口过滤与截断。
 * 大源（东财合作方 94 条、界面 30 条）不截断会挤掉其它源：日报只取几条，
 * 池子里多出来的全是同质新闻。只有配了 max_items 才按时间重排——
 * 部分镜像把旧条目排在最前，直接 slice 会把当天的切掉。
 */
export function pickFeed(
  feed: Array<{ title?: string; link?: string; publishedAt?: string }>,
  cutoff: number,
  maxItems?: number,
): Item[] {
  const now = Date.now();
  const kept: Array<{ item: Item; ts: number }> = [];
  for (const raw of feed) {
    if (!raw.title || !raw.link) continue;
    const ts = raw.publishedAt ? Date.parse(raw.publishedAt) : Number.NaN;
    const usable = Number.isFinite(ts);
    if (usable && ts < cutoff) continue;

    // 落在未来 1 小时以上的条目：钳到 now 再保留，不改其他字段。
    // 不钳的话它「永不过期」（永远晚于 cutoff），逐源统计里的「最新」还会显示成明天，
    // 而新闻不可能比抓取时间更新。宁可把它当成刚发生，也不让未来时间参与新鲜度判断。
    let stamp = ts;
    let publishedAt = raw.publishedAt ?? '';
    if (usable && ts > now + FUTURE_TOLERANCE_MS) {
      stamp = now;
      publishedAt = new Date(now).toISOString();
    }

    kept.push({
      item: { title: raw.title, link: raw.link, publishedAt },
      ts: usable ? stamp : 0,
    });
  }
  if (maxItems === undefined) return kept.map((row) => row.item);
  kept.sort((a, b) => b.ts - a.ts);
  return kept.slice(0, maxItems).map((row) => row.item);
}

/** 方便测试构造「N 天前」的时间戳 */
export function daysAgo(days: number, now = Date.now()): number {
  return now - days * DAY_MS;
}
