/**
 * 从模型回复里抠出 JSON。
 *
 * 提示词写死了「只输出 JSON，不要代码块」，但模型偶尔还是会包一层 ```json 或前面加句人话；
 * 一次格式抖动就让整只猫失败、连带日报晚点（老仓 2026-11-24 news-editor 连挂两次），不值得。
 * 依次试：整段 → 代码块里那段 → 第一个配平的 {...} / [...]。
 */
export function parseJsonLoose(text: string): unknown {
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error('提示词动作返回的是空内容');
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]?.trim();
  // 两种括号都截一段，谁在前面先试谁：`[{...}]` 若先试花括号只会捞到里面那个对象
  const slices = [
    { at: raw.indexOf('{'), text: sliceBalanced(raw, '{', '}') },
    { at: raw.indexOf('['), text: sliceBalanced(raw, '[', ']') },
  ]
    .filter((item) => item.text)
    .sort((a, b) => a.at - b.at)
    .map((item) => item.text);
  for (const candidate of [raw, fenced, ...slices]) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // 试下一种
    }
  }
  throw new Error('提示词动作返回的不是 JSON');
}

/** 取第一个配平的花括号/方括号片段，字符串里的括号不算。 */
function sliceBalanced(text: string, open: string, close: string): string | null {
  const start = text.indexOf(open);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}
