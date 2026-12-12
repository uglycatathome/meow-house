import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { CapabilitySet } from '../permissions/capabilities.js';
import { readPluginManifest } from './manifests.js';
import { resolvePluginFile } from './paths.js';

/**
 * 投递器插件（`kind: 'deliverer'`）。
 *
 * 与面板的相似处：都住在同一个插件根里、都只消费清单、坏插件不拖垮整座小屋。
 * 与面板的差别：面板是静态页（内核不执行它），投递器**要执行**——入口会被打包、
 * 在一个独立子进程里跑，联网受 `net:` 闸门约束、读密钥受 `secret:` 权限约束。
 *
 * 能力集在加载时就算好（`CapabilitySet.from`）：投递器不像动作那样有 `io` 展开，
 * 它能要什么完全由清单决定，所以没有「运行时才知道具体频道」的问题。
 */
export interface DelivererEntry {
  id: string;
  name: string;
  version: string;
  description?: string;
  /** 插件目录（绝对） */
  dir: string;
  /** 清单里的相对入口，如 `main.ts` */
  entry: string;
  /** 入口文件的绝对路径（已确认在插件目录内） */
  entryPath: string;
  /** 配置里是否必须给 target；宣言 `requiresTarget: false` 的渠道自带收件人 */
  requiresTarget: boolean;
  /** 这个插件能被允许做的事：`net` 前缀、`secret` 名字都在里面 */
  capabilities: CapabilitySet;
  /** 授权清单的展示串（安装器与控制台原样显示） */
  permissions: string[];
}

export interface DelivererRegistryOptions {
  /** 扫描根（平铺目录）。内置在前、外挂在后。 */
  dirs: string[];
}

export class DelivererRegistry {
  private deliverers = new Map<string, DelivererEntry>();
  private errors = new Map<string, string>();
  /** reload 串行化：并发 load 不会互相看到半张表。 */
  private loading: Promise<void> = Promise.resolve();

  constructor(private readonly opts: DelivererRegistryOptions) {}

  load(): Promise<void> {
    const run = this.loading.then(() => this.doLoad());
    this.loading = run.catch(() => undefined);
    return run;
  }

  private async doLoad(): Promise<void> {
    const previous = new Map(this.deliverers);
    const next = new Map<string, DelivererEntry>();
    const nextErrors = new Map<string, string>();

    for (const root of this.opts.dirs) {
      let entries: import('node:fs').Dirent[] = [];
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch {
        // 没有这个目录 = 这个根里什么都没装，是合法状态
        continue;
      }

      for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        // 跨根同 id 由装配层提前拦掉；这里保证先扫到的生效
        if (next.has(entry.name) || nextErrors.has(entry.name)) continue;
        const dir = path.join(root, entry.name);
        try {
          const read = await readPluginManifest(dir);
          // 清单坏了要报错，不能当成「不是我的事」——那会让一个写坏的投递器静默消失
          if (read.error) throw new Error(read.error);
          if (!read.manifest) continue;
          if (read.manifest.kind !== 'deliverer') continue;
          const manifest = read.manifest;
          if (manifest.id !== entry.name) throw new Error('plugin.json 的 id 与目录名不一致');
          if (!manifest.entry) throw new Error('deliverer 插件缺少 entry 字段');

          const entryPath = resolvePluginFile(dir, manifest.entry, 'entry');
          const info = await stat(entryPath).catch(() => null);
          if (!info?.isFile()) throw new Error(`清单声明的入口不存在：${manifest.entry}`);

          next.set(manifest.id, {
            id: manifest.id,
            name: manifest.name,
            version: manifest.version,
            ...(manifest.description ? { description: manifest.description } : {}),
            dir,
            entry: manifest.entry.replace(/\\/g, '/'),
            entryPath,
            requiresTarget: manifest.deliverer?.requiresTarget ?? true,
            // 投递器没有 io 展开：清单就是它的全部权限来源
            capabilities: CapabilitySet.from({
              io: { read: [], write: [] },
              permissions: manifest.permissions,
            }),
            permissions: [...manifest.permissions],
          });
        } catch (error) {
          nextErrors.set(entry.name, error instanceof Error ? error.message : String(error));
          // 改坏了不该让渠道当场停摆：沿用上一版，直到改对或重启
          const old = previous.get(entry.name);
          if (old) next.set(entry.name, old);
        }
      }
    }

    this.deliverers = next;
    this.errors = nextErrors;
  }

  list(): DelivererEntry[] {
    return [...this.deliverers.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  get(id: string): DelivererEntry | undefined {
    return this.deliverers.get(id);
  }

  loadError(id: string): string | undefined {
    return this.errors.get(id);
  }

  errorList(): Array<{ id: string; error: string }> {
    return [...this.errors.entries()].map(([id, error]) => ({ id, error }));
  }
}
