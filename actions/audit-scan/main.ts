import { ctx } from '@meow-house/sdk';

export default async function (): Promise<unknown> {
  const agents = await ctx.agents.list();
  const list = await ctx.actions.list();
  let logSummary = '';
  try {
    logSummary = await ctx.logs.summary();
  } catch {
    logSummary = '';
  }
  const sharedActions = [];
  for (const item of list) {
    const id = String(item.id ?? '');
    if (!id) continue;
    let source: unknown = null;
    if (item.hasPrompt) {
      try {
        source = await ctx.actions.source(id);
      } catch {
        source = null;
      }
    }
    sharedActions.push({ ...item, source });
  }
  const report = [];
  for (const summary of agents) {
    const id = String(summary.id ?? '');
    if (!id || id === ctx.agentId) continue;
    const source = await ctx.agents.inspect(id);
    report.push({
      id,
      runtime: summary.runtime,
      lastRun: summary.lastRun,
      actions: source.actions,
      recentRuns: source.recentRuns,
    });
  }
  return { scannedAt: new Date().toISOString(), logSummary, sharedActions, agents: report };
}
