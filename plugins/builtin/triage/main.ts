import { ctx } from '@meow-house/sdk';

export default async function (): Promise<unknown> {
  const event = (ctx.input ?? {}) as { agentId?: string; runId?: string; consecutiveFailures?: number };
  if (!event.agentId) throw new Error('缺少 agent.sick 事件目标');
  const source = await ctx.agents.inspect(event.agentId);
  return { target: event.agentId, event, source };
}
