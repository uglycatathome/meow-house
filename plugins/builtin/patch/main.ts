import { ctx } from '@meow-house/sdk';

interface Diagnosis {
  target?: string;
  reason?: string;
  rootCause?: string;
  plan?: string;
}

interface Patch {
  reason?: string;
  files?: Array<{ path: string; content: string }>;
}

export default async function (): Promise<unknown> {
  const diagnosis = (ctx.input ?? {}) as Diagnosis;
  const target = String(diagnosis.target ?? '');
  if (!target) throw new Error('诊断结果缺少 target');
  const purpose = await ctx.prompt();
  const source = await ctx.agents.inspect(target);
  const result = await ctx.callAI({
    messages: [
      { role: 'system', content: `${purpose}\n\n只输出 JSON，不要解释，不要代码块。` },
      { role: 'user', content: JSON.stringify({ diagnosis, source }) },
    ],
  });
  const patch = JSON.parse(result.content) as Patch;
  if (!patch.files || patch.files.length === 0) {
    await ctx.log('医生未给出可执行修复，交回人工处理');
    return { target, skipped: true };
  }
  try {
    const applied = await ctx.agents.fix(target, {
      reason: patch.reason ?? diagnosis.reason ?? diagnosis.rootCause ?? '自动修复',
      files: patch.files,
    });
    return { target, ...applied };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await ctx.log(`修复被服务端拒绝: ${message}`);
    for (const file of patch.files) {
      console.log(`拟改 ${file.path}（${file.content.length} 字符）:\n${file.content.slice(0, 800)}`);
    }
    throw error;
  }
}
