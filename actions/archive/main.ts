import { createHash } from 'node:crypto';
import { ctx } from '@meow-house/sdk';

interface Item {
  title: string;
  link: string;
  publishedAt: string;
  category: string;
  summary: string;
  why: string;
}

const CATEGORIES = ['invest', 'startup', 'side', 'career', 'topic', 'life'] as const;
type Category = (typeof CATEGORIES)[number];

const ALIASES: Record<string, Category> = {
  invest: 'invest',
  investment: 'invest',
  投资: 'invest',
  startup: 'startup',
  创业: 'startup',
  side: 'side',
  'side-hustle': 'side',
  副业: 'side',
  career: 'career',
  职业: 'career',
  topic: 'topic',
  topics: 'topic',
  选题: 'topic',
  life: 'life',
  livelihood: 'life',
  民生: 'life',
  惠民: 'life',
  惠民政策: 'life',
};

const sha1 = (value: string) => createHash('sha1').update(value).digest('hex');

export default async function run(): Promise<{ written: number; skipped: number }> {
  const prefix = String((ctx.params as { channelPrefix?: string }).channelPrefix ?? 'news');
  const items = (ctx.input ?? []) as Item[];
  let written = 0;
  let skipped = 0;

  for (const item of items) {
    const category = ALIASES[String(item.category ?? '').trim().toLowerCase()];
    if (!category) {
      skipped += 1;
      await ctx.log(`跳过未知分类: ${String(item.category)} | ${item.title}`);
      continue;
    }
    try {
      await ctx.writeData({
        zone: 'channels',
        channel: `${prefix}-${category}`,
        title: item.title,
        body: `## ${item.title}\n\n${item.summary}\n\n### 为什么重要\n${item.why}\n\n[原文](${item.link})`,
        source_url: item.link,
        dedupe_key: `sha1:${sha1(item.link)}`,
        tags: [category],
      });
      written += 1;
    } catch (error) {
      skipped += 1;
      await ctx.log(`写入失败: ${item.link} ${String(error)}`);
    }
  }
  console.log(`归档完成：${written} 条，跳过 ${skipped} 条`);
  return { written, skipped };
}
