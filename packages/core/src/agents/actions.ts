import { existsSync } from 'node:fs';
import { access, readdir } from 'node:fs/promises';
import path from 'node:path';
import { readMd } from '../lib/mdFile.js';
import { classifyDir, hasDefinition, readPluginManifest } from '../plugins/manifests.js';
import { CapabilitySet } from '../permissions/capabilities.js';
import { actionSchema } from './schema.js';
import type { ActionMeta, AgentMetaV3, ResolvedAction } from './types.js';

const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

export interface ActionLibraryOptions {
  /**
   * 扫描根（平铺目录），P9 起可以有多个：内置在前、外挂在后。
   * 每个根里既有动作也有猫，靠 `plugin.json` 的 kind 区分——一个实例扫多根，
   * 是为了让「外挂的猫引用内置动作」仍然成立（同一张表里能查到）。
   */
  dirs: string[];
  channelExists: (id: string) => boolean;
  sourceExists: (id: string) => boolean;
  providerExists: (id: string) => boolean;
  /**
   * 是否强制每个目录都有 `plugin.json`。
   * 仓库的 `plugins/builtin` 打开（P2 起插件必须有清单）；测试临时目录保持关闭。
   */
  requireManifest?: boolean;
}

/**
 * action 库：把 `action.md` 读成 `ActionMeta`，再按猫的定义把参数、io、模型解析成
 * `ResolvedAction`。
 *
 * 校验放在这里而不是运行时，是因为这些错误必须在**加载期**变成「这只猫没上岗」，
 * 而不是七点半跑到第三步才发现「引用了不存在的频道」——那时聊天记录里只剩一条失败。
 */
export class ActionLibrary {
  private readonly actions = new Map<string, ActionMeta>();
  private readonly errors = new Map<string, string>();
  /**
   * 清单里的权限串（id → permissions）。
   *
   * 单独存一张表而不是塞进 `ActionMeta`：`ActionMeta` 是 `action.md` 的形状，
   * 混进清单字段会让「读 action.md 就知道能干什么」这件事变得不成立。
   * 没有清单的动作**不在这张表里**——`CapabilitySet.from` 见到 undefined 就按可信处理。
   */
  private readonly manifestPermissions = new Map<string, string[]>();
  /**
   * 每个动作插件**来自哪个根**：`id → 绝对目录`。
   *
   * P9 之前这个位置是「`actionsDir` + id」拼出来的；两个扫描根之后不能再拼了——
   * 内置的在外挂旁边、外挂的不在内置里，拼错一个根就会「加载对了、跑的时候读不到脚本」。
   * 从扫描结果里记下来，谁问都只走 {@link ActionLibrary.dirOf}。
   */
  private readonly pluginDirs = new Map<string, string>();

  constructor(private readonly opts: ActionLibraryOptions) {}

  async load(): Promise<void> {
    this.actions.clear();
    this.errors.clear();
    this.manifestPermissions.clear();
    this.pluginDirs.clear();

    for (const root of this.opts.dirs) {
      let entries: import('node:fs').Dirent[] = [];
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch {
        // 没有这个目录不是错误：空库也能跑（测试与最小安装都是这样）
        continue;
      }
      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        // 跨根同 id 由装配层提前拦掉（见 plugins/roots.ts）；这里再防一手，
        // 保证「先扫到的那个生效」而不是后者悄悄覆盖
        if (this.actions.has(entry.name) || this.errors.has(entry.name)) continue;
        const dir = path.join(root, entry.name);
        try {
          const manifestRead = await readPluginManifest(dir);
          // 平铺目录里也有猫：kind 不是 action 就直接跳过，别当成坏动作记一笔
          const classify = classifyDir(entry.name, manifestRead, 'action', {
            requireManifest: this.opts.requireManifest ?? false,
            hasDefinition: await hasDefinition(dir, 'action'),
          });
          if (classify.skip) continue;
          const meta = actionSchema.parse((await readMd(path.join(dir, 'action.md'))).data) as ActionMeta;
          if (meta.id !== entry.name) throw new Error(`action id 与目录名不一致: ${meta.id}`);
          if (manifestRead.manifest && manifestRead.manifest.id !== meta.id) {
            throw new Error(`plugin.json 的 id 是 ${manifestRead.manifest.id}，action.md 里是 ${meta.id}`);
          }
          await this.assertFiles(meta, dir);
          this.actions.set(meta.id, meta);
          this.pluginDirs.set(meta.id, dir);
          if (manifestRead.manifest) this.manifestPermissions.set(meta.id, manifestRead.manifest.permissions);
        } catch (error) {
          this.errors.set(entry.name, error instanceof Error ? error.message : String(error));
        }
      }
    }
  }

  /** 声明了 `script` / `prompt` 就必须真有那个文件：缺文件是配置错误，不是运行时意外。 */
  private async assertFiles(meta: ActionMeta, dir: string): Promise<void> {
    if (meta.script) await access(path.join(dir, meta.script));
    if (meta.prompt) await access(path.join(dir, meta.prompt));
  }

  list(): ActionMeta[] {
    return [...this.actions.values()];
  }

  get(id: string): ActionMeta | undefined {
    return this.actions.get(id);
  }

  errorsList(): Array<{ id: string; error: string }> {
    return [...this.errors.entries()].map(([id, error]) => ({ id, error }));
  }

  /** 这个动作插件所在的绝对目录（P9 起不再靠「根 + id」拼）。 */
  dirOf(id: string): string | undefined {
    return this.pluginDirs.get(id);
  }

  /** 把猫的 action 实例逐个解析；任何一个不合格就整只猫加载失败（抛错由 registry 接住）。 */
  resolveAgent(agent: AgentMetaV3, agentDir: string): ResolvedAction[] {
    return agent.actions.map((instance, index) => this.resolveOne(agent, instance, index, agentDir));
  }

  private resolveOne(
    agent: AgentMetaV3,
    instance: AgentMetaV3['actions'][number],
    index: number,
    agentDir: string,
  ): ResolvedAction {
    const meta = this.actions.get(instance.id);
    if (!meta) throw new Error(`未找到 action: ${instance.id}`);
    const params: Record<string, unknown> = { ...instance.params };
    for (const param of meta.params) {
      if (params[param.key] === undefined && param.default !== undefined) {
        params[param.key] = param.default;
      }
      const value = params[param.key];
      if (value === undefined) {
        if (param.required) throw new Error(`action ${meta.id} 缺少参数 ${param.key}`);
        continue;
      }
      this.assertParam(meta, param, value);
    }

    // io 里的 {{channel}} 之类在这里就填好：运行时拿到的必须是真实频道名，
    // 否则权限校验会对着字面量 `{{channel}}` 放行或拒绝，两种都是事故。
    const io = {
      read: meta.io.read.map((value) => this.fill(value, params, meta.id)),
      write: meta.io.write.map((value) => this.fill(value, params, meta.id)),
    };
    for (const channel of [...io.read, ...io.write]) {
      if (!this.opts.channelExists(channel)) {
        throw new Error(`action ${meta.id} 引用了不存在的频道: ${channel}`);
      }
    }

    // 数据权限用展开后的 io；ai/net/outbox 用清单（清单里的 data 串是模板，运行时不可用，
    // 见 permissions/capabilities.ts 的说明）
    const capabilities = CapabilitySet.from({
      io,
      permissions: this.manifestPermissions.get(meta.id),
    });

    const provider = instance.ai?.provider ?? agent.ai.provider;
    if (!this.opts.providerExists(provider)) {
      throw new Error(`action ${meta.id} 的 provider 不存在: ${provider}`);
    }
    const ai = {
      provider,
      model: instance.ai?.model ?? meta.ai?.model ?? agent.ai.model,
      temperature: instance.ai?.temperature ?? meta.ai?.temperature ?? agent.ai.temperature,
      ...(instance.ai?.maxTokens ?? meta.ai?.maxTokens
        ? { maxTokens: instance.ai?.maxTokens ?? meta.ai?.maxTokens }
        : {}),
    };

    const actionDir = this.pluginDirs.get(meta.id);
    if (instance.mode !== 'copy' && !actionDir) {
      // 查到了定义却没有来源目录 = 装配问题；不要在运行时猜一个路径出来
      throw new Error(`action ${meta.id} 没有来源目录（加载表与扫描结果不一致）`);
    }
    const baseDir =
      instance.mode === 'copy' ? path.join(agentDir, 'actions', meta.id) : (actionDir as string);

    const scriptPath = meta.script ? path.join(baseDir, meta.script) : null;
    const promptPath = meta.prompt ? path.join(baseDir, meta.prompt) : null;

    /**
     * copy 模式的文件在猫目录里，`assertFiles` 只看库目录，这里得单独查。
     * 老仓靠 esbuild 编译报错来暴露（"副本目录不存在"），进程内没有编译这一步，
     * 不查就会变成「加载成功、七点半跑到这步才炸」。
     */
    if (instance.mode === 'copy') {
      for (const file of [scriptPath, promptPath]) {
        if (file && !existsSync(file)) {
          throw new Error(`action ${meta.id} 的私有副本缺少文件: ${path.relative(baseDir, file)}`);
        }
      }
    }

    return {
      index,
      id: meta.id,
      name: meta.name,
      room: meta.room,
      params,
      io,
      capabilities,
      ai,
      onError: meta.onError,
      scriptPath,
      promptPath,
    };
  }

  private assertParam(meta: ActionMeta, param: ActionMeta['params'][number], value: unknown): void {
    const fail = (expect: string): never => {
      throw new Error(`action ${meta.id} 参数 ${param.key} 需要 ${expect}`);
    };
    switch (param.type) {
      case 'number':
        if (typeof value !== 'number' || Number.isNaN(value)) fail('数字');
        break;
      case 'boolean':
        if (typeof value !== 'boolean') fail('布尔值');
        break;
      case 'string':
        if (typeof value !== 'string') fail('字符串');
        break;
      case 'channel':
        if (typeof value !== 'string' || !this.opts.channelExists(value)) fail('存在的频道');
        break;
      case 'sources': {
        if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) fail('源 id 数组');
        for (const id of value as string[]) {
          if (!this.opts.sourceExists(id)) fail(`存在的源（${id}）`);
        }
        break;
      }
      case 'select':
        if (typeof value !== 'string' || !(param.options ?? []).includes(value)) fail('选项之一');
        break;
    }
  }

  private fill(template: string, params: Record<string, unknown>, actionId: string): string {
    return template.replace(PLACEHOLDER, (_match, key: string) => {
      const value = params[key];
      if (value === undefined) throw new Error(`action ${actionId} 的 io 占位符缺少参数: ${key}`);
      return String(value);
    });
  }
}
