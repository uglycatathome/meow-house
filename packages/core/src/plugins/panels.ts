import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { readPluginManifest } from './manifests.js';

/**
 * 面板插件（`kind: 'panel'`）。
 *
 * 面板是**纯静态页**：内核不执行它的代码，只把它 `panel` 文件所在目录按
 * `/plugins/<id>/<version>/...` 托管出去，页面在 iframe 沙箱里跑。所以这里
 * 不打包、不起子进程，只做三件事：找出装了哪些、校验入口文件在不在、
 * 记住静态根（绝对路径）。
 *
 * 两个刻意的取舍：
 * 1. **坏面板不拖垮整座小屋**：清单读不懂、入口缺失都按 id 记错，沿用上一版。
 *    一块面板坏了不该让猫和动作一起停摆——与 `AgentRegistry` 同一套处置。
 * 2. **入口路径必须落在插件目录内**：`panel: '../../etc/passwd'` 这种写法在
 *    校验层就拒掉，别把「静态托管根」交给一个能跑到别处的路径。
 */
export interface PanelEntry {
  id: string;
  name: string;
  version: string;
  description?: string;
  /** 插件目录（绝对） */
  dir: string;
  /** 清单里的相对入口，如 `dist/panel.html`（统一成 `/` 分隔） */
  entry: string;
  /** 静态资源根（绝对）= 入口文件所在目录 */
  assetDir: string;
  /** 面板页 URL：`/plugins/<id>/<version>/<文件名>` */
  url: string;
}

export interface PanelRegistryOptions {
  /** 扫描根（平铺目录）。内置在前、外挂在后。 */
  dirs: string[];
}

export class PanelRegistry {
  private panels = new Map<string, PanelEntry>();
  private errors = new Map<string, string>();
  /** reload 串行化：并发 load 不会互相看到半张面板表。 */
  private loading: Promise<void> = Promise.resolve();

  constructor(private readonly opts: PanelRegistryOptions) {}

  load(): Promise<void> {
    const run = this.loading.then(() => this.doLoad());
    this.loading = run.catch(() => undefined);
    return run;
  }

  private async doLoad(): Promise<void> {
    const previous = new Map(this.panels);
    const next = new Map<string, PanelEntry>();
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
          // 清单坏了要报错，不能当成「不是我的事」——那会让一块写坏的面板静默消失
          if (read.error) throw new Error(read.error);
          // 没有清单、或声明了别的 kind：不是我的事，安静跳过
          if (!read.manifest) continue;
          if (read.manifest.kind !== 'panel') continue;
          const manifest = read.manifest;
          if (manifest.id !== entry.name) throw new Error('plugin.json 的 id 与目录名不一致');
          if (!manifest.panel) throw new Error('panel 插件缺少 panel 字段');

          const entryFile = safePanelEntry(dir, manifest.panel);
          const info = await stat(entryFile).catch(() => null);
          if (!info?.isFile()) throw new Error(`清单声明的面板页不存在：${manifest.panel}`);

          const assetDir = path.dirname(entryFile);
          next.set(manifest.id, {
            id: manifest.id,
            name: manifest.name,
            version: manifest.version,
            ...(manifest.description ? { description: manifest.description } : {}),
            dir,
            entry: manifest.panel.replace(/\\/g, '/'),
            assetDir,
            url: `/plugins/${manifest.id}/${encodeURIComponent(manifest.version)}/${encodeURIComponent(
              path.basename(entryFile),
            )}`,
          });
        } catch (error) {
          nextErrors.set(entry.name, error instanceof Error ? error.message : String(error));
          // 改坏了不该让面板当场消失：沿用上一版，直到改对或重启
          const old = previous.get(entry.name);
          if (old) next.set(entry.name, old);
        }
      }
    }

    this.panels = next;
    this.errors = nextErrors;
  }

  list(): PanelEntry[] {
    return [...this.panels.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  get(id: string): PanelEntry | undefined {
    return this.panels.get(id);
  }

  /** 面板插件所在目录（静态托管之外的读写，例如 doctor）。 */
  dirOf(id: string): string | undefined {
    return this.panels.get(id)?.dir;
  }

  loadError(id: string): string | undefined {
    return this.errors.get(id);
  }

  errorList(): Array<{ id: string; error: string }> {
    return [...this.errors.entries()].map(([id, error]) => ({ id, error }));
  }
}

/**
 * 把清单里的相对路径解析成绝对文件，并确保它没跑出插件目录。
 *
 * 拒绝：空串、绝对路径、盘符、任何 `..` 段、点文件。都不是洁癖——
 * 托管根会直接照着这个目录读盘，路径一旦能外跳，静态路由就成了任意文件读取。
 */
function safePanelEntry(dir: string, rel: string): string {
  const normalized = rel.replace(/\\/g, '/').trim();
  if (!normalized) throw new Error('panel 字段不能为空');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`panel 必须是插件目录内的相对路径，收到 ${rel}`);
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))) {
    throw new Error(`panel 路径不允许空段、点段或隐藏文件：${rel}`);
  }
  const abs = path.resolve(dir, normalized);
  const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (abs !== dir && !abs.startsWith(prefix)) {
    throw new Error(`panel 路径跑出了插件目录：${rel}`);
  }
  return abs;
}
