import { XMLParser } from 'fast-xml-parser';

/**
 * RSS / Atom 解析。
 *
 * 放在 SDK 而不是内核里：抓取是 action 插件干的活（P2 的 `rss-fetch`），
 * 插件不许 import 内核，所以这个纯函数必须从 SDK 出。
 */

export interface FeedItem {
  title: string;
  link: string;
  summary: string;
  publishedAt: string;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  /**
   * 正文段落（description / content）不参与 XML 解析，直接原样保留成字符串。
   *
   * 两个理由：
   * 1. 我们只用 title / link / 时间，正文进不了频道文件，解析它是白烧 CPU；
   * 2. IT之家这类源把整篇文章塞进 description，里面全是 `&lt;p&gt;` 这类实体，
   *    60 条就把 fast-xml-parser 的实体展开上限（1000）撞爆并**抛错**，
   *    整个 parseFeed 被 try/catch 吞成空数组——这正是该源长期 0 条的真因。
   */
  stopNodes: ['*.description', '*.content', '*.content:encoded'],
});

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
};

function codePoint(raw: string, radix: number): string {
  const value = Number.parseInt(raw, radix);
  if (!Number.isFinite(value) || value <= 0 || value > 0x10ffff) return '';
  try {
    return String.fromCodePoint(value);
  } catch {
    return '';
  }
}

/**
 * 标题里的实体会原样进池子：TechCrunch / MarketWatch / Ars 把标题放在 CDATA 里，
 * XML 解析器不解码 CDATA 内容，于是池子里是 `S&#038;P`、`it&#x2019;s` 这种字符串，
 * 喂给模型和写进日报都很糟。
 *
 * 先解数字引用再解命名实体：单次扫描不回头，`&amp;lt;` 只会变成 `&lt;` 而不会变成 `<`。
 * 注意 CDATA 之外的标题已经被解析器解过一次，这里再解一次等于解两层——新闻标题里出现
 * 字面 `&amp;` 的概率极低，换来 CDATA 源干净可读，值。
 */
export function decodeEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (_all, hex: string) => codePoint(hex, 16))
    .replace(/&#(\d+);/g, (_all, dec: string) => codePoint(dec, 10))
    .replace(/&([a-z]+);/gi, (all, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? all);
}

function pickText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (value && typeof value === 'object' && '#text' in value) {
    return pickText((value as Record<string, unknown>)['#text']);
  }
  return '';
}

function pickLink(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    const node = value as Record<string, unknown>;
    if (typeof node['@_href'] === 'string') return node['@_href'].trim();
    return pickText(node).trim();
  }
  return '';
}

/** 解析失败或不是 feed 时返回空数组 —— 抓取方据此报「本次 0 条」，而不是让整只猫挂掉。 */
export function parseFeed(xml: string): FeedItem[] {
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(xml) as Record<string, unknown>;
  } catch {
    return [];
  }

  if (doc?.rss && typeof doc.rss === 'object') {
    const channel = (doc.rss as Record<string, unknown>).channel;
    if (channel && typeof channel === 'object') {
      return asArray((channel as Record<string, unknown>).item)
        .map((raw) => {
          const item = (raw ?? {}) as Record<string, unknown>;
          return {
            title: decodeEntities(pickText(item.title)).trim(),
            link: pickLink(item.link),
            summary: pickText(item.description).trim(),
            publishedAt: pickText(item.pubDate),
          };
        })
        .filter((item) => item.title && item.link);
    }
  }

  if (doc?.feed && typeof doc.feed === 'object') {
    const feed = doc.feed as Record<string, unknown>;
    return asArray(feed.entry)
      .map((raw) => {
        const entry = (raw ?? {}) as Record<string, unknown>;
        return {
          title: decodeEntities(pickText(entry.title)).trim(),
          link: pickLink(entry.link),
          summary: pickText(entry.summary ?? entry.content).trim(),
          publishedAt: pickText(entry.updated ?? entry.published),
        };
      })
      .filter((item) => item.title && item.link);
  }

  return [];
}
