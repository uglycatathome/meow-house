import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AgentRegistry } from '../agents/registry.js';
import { requireAdmin, requireUser } from '../auth/guards.js';
import type { ConfigStore } from '../config/configStore.js';
import type { OutboxService } from '../delivery/outbox.js';
import { localDate, type LogStore } from '../logs/store.js';

/**
 * 3D 小屋的家具面板专用只读接口。
 *
 * 为什么单独一组，而不是让页面去拼现成接口：
 * - 长餐桌要「最新一期日报全文」，正文在 outbox 里，公开的 `/api/data` 读不到；
 * - 花房茶桌/老账房要按天/按月的聚合，逐条拉日志既慢又会把失败记录截断；
 * - 技能书架要「每只猫 + 每只猫的技能名」，逐个 `/api/agents/:id` 是 N 次请求。
 *
 * 这里只做读取和一处记账写入（月租），所有写操作仍然走原有配置接口。
 */
export function registerHomeRoutes(
  app: FastifyInstance,
  deps: {
    config: ConfigStore;
    outbox: OutboxService;
    registry: AgentRegistry;
    logStore: LogStore;
  },
): void {
  app.get('/api/home/digest', { preHandler: requireUser }, async (req) => {
    const digest = await deps.outbox.latestProductForUser(req.user!.username, 'daily-digest');
    if (!digest) return { digest: null };
    // id 形如 2026-11-24-owner，取前面那段日期；取不到就 null，由界面显示「未标注日期」
    const date = /^(\d{4}-\d{2}-\d{2})/.exec(digest.id)?.[1] ?? null;
    return {
      digest: {
        id: digest.id,
        date,
        status: digest.status,
        itemCount: digest.itemCount,
        createdAt: digest.createdAt,
        deliverAt: digest.deliverAt,
        body: digest.markdown,
      },
    };
  });

  app.get('/api/home/skills', { preHandler: requireAdmin }, async () => {
    const cats = deps.registry.list().map((agent) => {
      const resolved = deps.registry.resolved(agent.id);
      return {
        id: agent.id,
        name: agent.cat.name,
        role: agent.cat.role,
        coat: agent.cat.palette?.coat ?? '',
        actions: agent.actions.map((instance) => {
          const meta = resolved.find((item) => item.id === instance.id);
          return {
            id: instance.id,
            name: meta?.name ?? instance.id,
            mode: instance.mode,
            room: meta?.room ?? null,
            hasPrompt: Boolean(meta?.promptPath),
          };
        }),
      };
    });
    return { cats };
  });

  app.get('/api/home/overview', { preHandler: requireAdmin }, async () => {
    const now = new Date();
    const today = localDate(now);
    const monthStart = localDate(new Date(now.getFullYear(), now.getMonth(), 1));
    const site = deps.config.getSite();
    const [todayStats, monthStats] = await Promise.all([
      deps.logStore.stats(today),
      deps.logStore.stats(monthStart, today),
    ]);
    return {
      generatedAt: now.toISOString(),
      today: { date: today, ...todayStats },
      month: { ...monthStats, from: monthStart, to: today },
      ledger: {
        rentCny: site.ops?.serverMonthlyCostCny ?? 0,
        rentNote: site.ops?.serverNote ?? '',
        budgetUsd: site.runtime.aiMonthlyBudgetUsd,
        timezone: site.site.timezone,
      },
    };
  });

  /** 老账房：把月租记进 `config/site.md`。**必须人填**，不编默认数字。 */
  app.put('/api/home/ledger', { preHandler: requireAdmin }, async (req) => {
    const body = z
      .object({
        rentCny: z.number().nonnegative().max(100000),
        rentNote: z.string().max(120).default(''),
      })
      .parse(req.body);
    const site = deps.config.getSite();
    await deps.config.saveSite({
      ...site,
      ops: { serverMonthlyCostCny: body.rentCny, serverNote: body.rentNote },
    });
    return { ok: true, ledger: { rentCny: body.rentCny, rentNote: body.rentNote } };
  });
}
