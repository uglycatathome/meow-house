import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { readMd } from '../lib/mdFile.js';
import { classifyDir, hasDefinition, readPluginManifest } from '../plugins/manifests.js';
import type { ActionLibrary } from './actions.js';
import { agentSchema } from './schema.js';
import type { AgentMetaV3, ResolvedAction } from './types.js';

export interface AgentRegistryOptions {
  /** 扫描根（平铺目录）。P9 起可以多个：内置在前、外挂在后。 */
  dirs: string[];
  library: ActionLibrary;
  /** 见 ActionLibraryOptions.requireManifest */
  requireManifest?: boolean;
}

/**
 * 猫名册：读 `agents/<id>/agent.md` → 校验 → 解析 action → 记住。
 *
 * **不做编译、不生成入口文件。** 老仓这里要 esbuild 打一个 `run.mjs` 出来给子进程跑；
 * 现在打包归执行器（`executor.ts`），产物落在 `data/.cache/actions/<id>/`，
 * 名册只负责「读定义 + 校验」，不写盘。
 * 加载失败的错误按 id 记住，让面板能显示「这只猫为什么没上岗」，而不是整个名册清空。
 *
 * **品种唯一**：`breed`（清单里的 slug，没有清单时退回 `agent.md` 的中文品种）
 * 是全屋唯一键——同一个品种装第二只，后来者被拒并记错。这是「一个品种 = 一只猫」
 * 的落地处；放在名册而不是安装器，是因为 `plugins/builtin` 是平铺的，
 * 同名品种可能就藏在隔壁目录里。
 */
export class AgentRegistry {
  private agents = new Map<string, { meta: AgentMetaV3; resolved: ResolvedAction[] }>();
  private errors = new Map<string, string>();
  /** 每只猫**来自哪个根**：`id → 绝对目录`（P9 起两个扫描根，不能再靠「根 + id」拼） */
  private agentDirs = new Map<string, string>();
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
    const previousDirs = new Map(this.agentDirs);
    const nextAgents = new Map<string, { meta: AgentMetaV3; resolved: ResolvedAction[] }>();
    const nextErrors = new Map<string, string>();
    const nextDirs = new Map<string, string>();

    const breedOwner = new Map<string, string>();
    for (const root of this.opts.dirs) {
      let entries: import('node:fs').Dirent[] = [];
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch {
        // 没有这个目录 = 这个根里一只猫都没装，是合法状态（首次启动就是这样）
        continue;
      }

      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        // 跨根同 id 由装配层提前拦掉（见 plugins/roots.ts）；这里保证先扫到的生效
        if (nextAgents.has(entry.name) || nextErrors.has(entry.name)) continue;
        const dir = path.join(root, entry.name);
        try {
          const manifestRead = await readPluginManifest(dir);
          const classify = classifyDir(entry.name, manifestRead, 'agent', {
            requireManifest: this.opts.requireManifest ?? false,
            hasDefinition: await hasDefinition(dir, 'agent'),
          });
          if (classify.skip) continue;
          const meta = agentSchema.parse((await readMd(path.join(dir, 'agent.md'))).data) as AgentMetaV3;
          if (meta.id !== entry.name) throw new Error('agent id 与目录名不一致');
          if (manifestRead.manifest && manifestRead.manifest.id !== meta.id) {
            throw new Error(`plugin.json 的 id 是 ${manifestRead.manifest.id}，agent.md 里是 ${meta.id}`);
          }
          // 只有清单声明了 `breed`（slug）才参与唯一性：slug 是协议层的身份键。
          // 没有清单的老目录，`cat.breed`（中文品种）只是展示名——拿它当键会把
          // 「两只测试猫都写着短毛」判成冲突，而那不是重复品种，只是没填品种。
          const breed = manifestRead.manifest?.breed;
          if (breed) {
            const owner = breedOwner.get(breed);
            if (owner) throw new Error(`品种 ${breed} 已被 ${owner} 占用（一个品种只能有一只猫）`);
            breedOwner.set(breed, meta.id);
          }
          const ids = meta.actions.map((a) => a.id);
          if (new Set(ids).size !== ids.length) throw new Error('action 不能重复');
          const resolved = this.opts.library.resolveAgent(meta, dir);
          nextAgents.set(meta.id, { meta, resolved });
          nextDirs.set(meta.id, dir);
        } catch (error) {
          nextErrors.set(entry.name, error instanceof Error ? error.message : String(error));
          // 改坏了定义不该让这只猫当场消失：沿用上一版，直到改对或重启
          const old = previous.get(entry.name);
          if (old) {
            nextAgents.set(entry.name, old);
            const oldDir = previousDirs.get(entry.name);
            if (oldDir) nextDirs.set(entry.name, oldDir);
          }
        }
      }
    }

    this.agents = nextAgents;
    this.errors = nextErrors;
    this.agentDirs = nextDirs;
  }

  /** 这只猫所在的绝对目录（prompt.md / memory / 私有动作副本都相对它）。 */
  dirOf(id: string): string | undefined {
    return this.agentDirs.get(id);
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
