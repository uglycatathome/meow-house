export const CATEGORY_LABELS: Record<string, string> = {
  'news-invest': '投资',
  'news-startup': '创业',
  'news-side': '副业',
  'news-career': '职业',
  'news-topic': '选题',
  'news-life': '惠民',
};

export interface DigestItem {
  channel: string;
  title: string;
  /**
   * 外文标题的中文版，由主编在选稿时给出（仅当 title 不是中文）。
   * 日报正文优先显示它：订阅者收的是中文日报，不该被一条英文标题打断；
   * title 仍保留原文，链接指向原文，溯源不受影响。
   */
  titleZh?: string;
  advice: string;
  why: string;
  link: string;
}

/**
 * 精品日报：一天默认 1 条、最多 3 条。没有合格信息时也要发一句说明，
 * 让订阅者知道「今天确实没有值得关注的信息」，而不是服务停了。
 *
 * 每块之间必须留空行：微信（Server酱 的 desp）走的是标准 markdown，
 * 单换行会被并成同一段，标题、标题括注、为什么、链接就挤成一坨
 * （老仓 2026-11-27 用户收到的日报就是这样）。空行才是分段。
 */
export function renderDigest(date: string, items: DigestItem[]): string {
  const lines = [`# ${date} 定制日报`, ''];
  if (items.length === 0) {
    lines.push('今天没有值得入选的重要信息。');
    return lines.join('\n');
  }

  items.forEach((entry, index) => {
    lines.push(`### ${index + 1}. ${entry.advice}`, '');
    const label = CATEGORY_LABELS[entry.channel];
    // 外文源：主编给了中文标题就用中文，没给（中文源）就用原文
    const title = entry.titleZh?.trim() || entry.title?.trim();
    if (title) lines.push(label ? `「${title}」（${label}）` : `「${title}」`, '');
    if (entry.why) lines.push(`为什么：${entry.why}`, '');
    if (entry.link) lines.push(`[原文](${entry.link})`, '');
  });
  return lines.join('\n').trimEnd();
}
