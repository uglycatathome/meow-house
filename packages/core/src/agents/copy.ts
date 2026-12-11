import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface CopyMeta {
  sourceId: string;
  copiedAt: string;
  sourceHash: string;
}

export interface CopyServiceOptions {
  /**
   * 动作库根 → 某个动作插件的绝对目录（P9 起插件可能在两个扫描根里，
   * 由 ActionLibrary 按扫描结果回答，别再拼字符串）。
   */
  actionDir: (actionId: string) => string | undefined;
  /** 猫目录 → 某只猫的绝对目录（私有副本放 `<猫目录>/actions/<动作>`）。 */
  agentDir: (agentId: string) => string | undefined;
}

/**
 * `mode: copy` 的 action 私有副本。
 *
 * 为什么允许把 action 拷进猫目录：医生猫要能改某只猫的这一步而不影响别人
 * （比如只给记者猫换 prompt）。副本旁放 `copy.json` 记源哈希，用来提示「库里的新版到了」。
 */
export class CopyService {
  constructor(private readonly opts: CopyServiceOptions) {}

  private libraryDir(actionId: string): string {
    const dir = this.opts.actionDir(actionId);
    if (!dir) throw new Error(`找不到动作 ${actionId} 的来源目录（插件没加载成功？）`);
    return dir;
  }

  private copyDir(agentId: string, actionId: string): string {
    const dir = this.opts.agentDir(agentId);
    if (!dir) throw new Error(`找不到猫 ${agentId} 的目录（插件没加载成功？）`);
    return path.join(dir, 'actions', actionId);
  }

  private metaFile(agentId: string, actionId: string): string {
    return path.join(this.copyDir(agentId, actionId), 'copy.json');
  }

  /**
   * 源目录的内容指纹。**含相对路径**：两个文件互换内容，或改名，都应该算「有更新」，
   * 只哈希内容会漏掉改名这种变更。
   */
  async hashActionFiles(actionId: string): Promise<string> {
    const hash = createHash('sha256');
    const files = (await this.walk(this.libraryDir(actionId))).sort();
    for (const file of files) {
      const relative = path.relative(this.libraryDir(actionId), file).split(path.sep).join('/');
      hash.update(relative);
      hash.update(await readFile(file));
    }
    return `sha256:${hash.digest('hex')}`;
  }

  async createCopy(agentId: string, actionId: string): Promise<CopyMeta> {
    const target = this.copyDir(agentId, actionId);
    // 副本目录里可能有医生的改动，但「重新拉一份」的语义就是覆盖，先清干净再拷
    await rm(target, { recursive: true, force: true });
    await mkdir(path.dirname(target), { recursive: true });
    await cp(this.libraryDir(actionId), target, {
      recursive: true,
      filter: (src) => !src.endsWith('copy.json'),
    });
    const meta: CopyMeta = {
      sourceId: actionId,
      copiedAt: new Date().toISOString(),
      sourceHash: await this.hashActionFiles(actionId),
    };
    await writeFile(this.metaFile(agentId, actionId), JSON.stringify(meta, null, 2), 'utf8');
    return meta;
  }

  async readCopyMeta(agentId: string, actionId: string): Promise<CopyMeta | null> {
    try {
      return JSON.parse(await readFile(this.metaFile(agentId, actionId), 'utf8')) as CopyMeta;
    } catch {
      return null;
    }
  }

  /** 源库改动过（或副本没有 meta）就该提示同步；副本不存在时返回 false。 */
  async hasUpdate(agentId: string, actionId: string): Promise<boolean> {
    const meta = await this.readCopyMeta(agentId, actionId);
    if (!meta) return false;
    try {
      return (await this.hashActionFiles(actionId)) !== meta.sourceHash;
    } catch {
      return false;
    }
  }

  async syncFromLibrary(agentId: string, actionId: string): Promise<CopyMeta> {
    // createCopy 已经把新哈希写进 copy.json，不需要再补一次写
    return this.createCopy(agentId, actionId);
  }

  async removeCopy(agentId: string, actionId: string): Promise<void> {
    await rm(this.copyDir(agentId, actionId), { recursive: true, force: true });
  }

  private async walk(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...(await this.walk(full)));
      else files.push(full);
    }
    return files;
  }
}
