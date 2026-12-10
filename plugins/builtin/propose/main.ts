import { ctx } from '@meow-house/sdk';

interface Item {
  scope?: string;
  target?: string;
  actionId?: string;
  reason?: string;
  files?: Array<{ path: string; content: string }>;
}

export default async function (): Promise<unknown> {
  const input = (ctx.input ?? {}) as { items?: Item[] };
  const items = Array.isArray(input.items) ? input.items : [];
  const submitted = [];
  const failed = [];
  for (const item of items.slice(0, 5)) {
    if (!item.files?.length) continue;
    const reason = String(item.reason ?? '巡检优化');
    try {
      if (item.scope === 'shared') {
        const actionId = String(item.actionId ?? item.target ?? '');
        if (!actionId) continue;
        const result = await ctx.actions.proposeChange(actionId, { reason, files: item.files });
        submitted.push({ scope: 'shared', actionId, ...result });
        continue;
      }
      const target = String(item.target ?? '');
      if (!target || target === ctx.agentId) continue;
      const result = await ctx.agents.proposeChange({ target, reason, files: item.files });
      submitted.push({ target, ...result });
    } catch (error) {
      const label = String(item.actionId ?? item.target ?? '');
      failed.push({ target: label, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { submitted, failed };
}
