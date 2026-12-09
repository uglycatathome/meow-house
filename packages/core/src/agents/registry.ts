import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readMd } from '../lib/mdFile.js';
import type { ActionLibrary } from './actions.js';
import { agentSchema } from './schema.js';
import type { AgentMetaV3, ResolvedAction } from './types.js';

export interface AgentRegistryOptions {
  /** 猫的定义目录（老仓是 `<root>/agents`，P2 会指向 plugins/builtin） */
  agentsDir: string;
  library: ActionLibrary;
}

/**
 * 猫名册：读 `agents/<id>/agent.md` → 校验 → 解析 action → 记住。
 *
 * **不做编译、不生成入口文件。** 老仓这里要 esbuild 打一个 `run.mjs` 出来给子进程跑，
 * 进程内执行没有这一步（P4 才把插件放回子进程，那时产物由构建管，不该由运行时写盘）。
 * 加载失败的错误按 id 记住，让面板能显示「这只猫为什么没上岗」，而不是整个名册清空。
 */
export class AgentRegistry {
  private agents = new Map<string, { meta: AgentMetaV3; resolved: ResolvedAction[] }>();
  private errors = new Map<string, string>();
  /** reload 串行化的排队尾巴：并发 load 不会互相看到半张名册。 */
  private loading: Promise<void> = Promise.resolve();

  constructor(private readonly opts: AgentRegistryOptions) {}

  load(): Promise<void> {
    const run = this.loading.then(() => this.doLoad());
    // 尾巴吞掉异常：一次失败的加载不能让后续 load 永远 reject
    this.loading = run.catch(() => undefined);
    return run;
  }

  private async doLoad(): Promise<void> {
    const previous = new Map(this.agents);
    const nextAgents = new Map<string, { meta: AgentMetaV3; resolved: ResolvedAction[] }>();
    const nextErrors = new Map<string, string>();

    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = await readdir(this.opts.agentsDir, { withFileTypes: true });
    } catch {
      // 没有 agents 目录 = 一只猫都没装，这是合法状态（首次启动就是这样）
      this.agents = nextAgents;
      this.errors = nextErrors;
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      try {
        const meta = agentSchema.parse(
          (await readMd(path.join(this.opts.agentsDir, entry.name, 'agent.md'))).data,
        ) as AgentMetaV3;
        if (meta.id !== entry.name) throw new Error('agent id 与目录名不一致');
        const ids = meta.actions.map((a) => a.id);
        if (new Set(ids).size !== ids.length) throw new Error('action 不能重复');
        const resolved = this.opts.library.resolveAgent(meta);
        nextAgents.set(meta.id, { meta, resolved });
      } catch (error) {
        nextErrors.set(entry.name, error instanceof Error ? error.message : String(error));
        // 改坏了定义不该让这只猫当场消失：沿用上一版，直到改对或重启
        const old = previous.get(entry.name);
        if (old) nextAgents.set(entry.name, old);
      }
    }

    this.agents = nextAgents;
    this.errors = nextErrors;
  }

  list(): AgentMetaV3[] {
    return [...this.agents.values()].map((agent) => agent.meta);
  }

  get(id: string): AgentMetaV3 | undefined {
    return this.agents.get(id)?.meta;
  }

  resolved(id: string): ResolvedAction[] {
    return this.agents.get(id)?.resolved ?? [];
  }

  loadError(id: string): string | undefined {
    return this.errors.get(id);
  }

  errorList(): Array<{ id: string; error: string }> {
    return [...this.errors.entries()].map(([id, error]) => ({ id, error }));
  }
}
