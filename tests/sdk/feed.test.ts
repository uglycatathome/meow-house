import { describe, expect, it } from 'vitest';
import { decodeEntities, parseFeed } from '../../packages/sdk/src/feed.ts';

describe('parseFeed', () => {
  it('正文里堆满实体的源也能解析（IT之家长期 0 条的真因）', () => {
    // 这类源把整篇文章塞进 description，`&lt;p&gt;` 实体 60 条就能把
    // fast-xml-parser 的实体展开上限（1000）撞爆并抛错，旧实现被 try/catch 吞成空数组。
    const body = '&lt;p data-vmark="a1"&gt;'.repeat(30);
    const items = Array.from({ length: 60 }, (_, i) =>
      `<item><title>第 ${i + 1} 条科技新闻</title><description>${body}</description>` +
      `<link>https://www.ithome.com/0/${i}.htm</link><pubDate>Thu, 26 Nov 2026 07:47:19 GMT</pubDate></item>`,
    ).join('');
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>IT之家</title>${items}</channel></rss>`;

    const parsed = parseFeed(xml);
    expect(parsed).toHaveLength(60);
    expect(parsed[0]!.title).toBe('第 1 条科技新闻');
    expect(parsed[0]!.link).toBe('https://www.ithome.com/0/0.htm');
    expect(Number.isNaN(Date.parse(parsed[0]!.publishedAt))).toBe(false);
  });

  it('atom 的 entry 走 href 属性取链接', () => {
    const xml = `<?xml version="1.0"?><feed><entry><title>一条 atom 条目</title>
      <link href="https://example.com/a"/><updated>2026-11-26T03:00:00Z</updated></entry></feed>`;
    expect(parseFeed(xml)).toEqual([
      { title: '一条 atom 条目', link: 'https://example.com/a', summary: '', publishedAt: '2026-11-26T03:00:00Z' },
    ]);
  });

  it('CDATA 标题里的实体会解码（国外源普遍这么写）', () => {
    // TechCrunch / MarketWatch 的标题放在 CDATA 里，XML 解析器不解码 CDATA，
    // 不解的话池子里是 `S&#038;P`、`it&#x2019;s`，模型和日报都会原样带上。
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><item>
      <title><![CDATA[S&#038;P considers Nvidia downgrade over &#8216;key man&#8217; risks]]></title>
      <link>https://techcrunch.com/a</link><pubDate>Thu, 26 Nov 2026 06:44:00 GMT</pubDate>
    </item><item>
      <title><![CDATA[Backblaze explains why it&#039;s sharing data &amp; more&#x2014;now]]></title>
      <link>https://techcrunch.com/b</link><pubDate>Thu, 26 Nov 2026 02:38:00 GMT</pubDate>
    </item></channel></rss>`;

    const parsed = parseFeed(xml);
    expect(parsed[0]!.title).toBe('S&P considers Nvidia downgrade over ‘key man’ risks');
    expect(parsed[1]!.title).toBe("Backblaze explains why it's sharing data & more—now");
  });

  it('非法码点不抛错，原样吞掉', () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><item>
      <title>奇怪的引用 &#9999999; 与 &#xZZ;</title><link>https://example.com/c</link>
    </item></channel></rss>`;
    expect(parseFeed(xml)[0]!.title).toBe('奇怪的引用  与 &#xZZ;');
  });

  it('不是 feed 的内容返回空数组而不是抛错', () => {
    expect(parseFeed('<html><body>反爬页</body></html>')).toEqual([]);
    expect(parseFeed('完全是乱码 \u0000')).toEqual([]);
  });

  it('缺标题或缺链接的条目被丢掉', () => {
    const xml = `<?xml version="1.0"?><rss><channel>
      <item><title>有标题没链接</title></item>
      <item><link>https://example.com/no-title</link></item>
      <item><title>正常</title><link>https://example.com/ok</link></item>
    </channel></rss>`;
    expect(parseFeed(xml).map((item) => item.title)).toEqual(['正常']);
  });
});

describe('decodeEntities', () => {
  it('先解数字引用再解命名实体，不连环解码', () => {
    expect(decodeEntities('A &amp; B')).toBe('A & B');
    expect(decodeEntities('&amp;lt;')).toBe('&lt;');
    expect(decodeEntities('it&#x2019;s')).toBe('it’s');
  });

  it('不认识的实体原样保留', () => {
    expect(decodeEntities('&unknown; &copy;')).toBe('&unknown; &copy;');
  });
});
