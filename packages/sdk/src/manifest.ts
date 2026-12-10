/**
 * 插件契约 v1。**这个文件是第三方唯一的编程面**，改动需走 apiVersion 升版 +
 * 弃用窗口，不允许内核单方面破约。
 */

export const PLUGIN_API_VERSION = 1;

/** 四类扩展点。deliverer 二期，其余首期。 */
export type PluginKind = 'action' | 'agent' | 'panel' | 'deliverer';

export interface PluginManifest {
  /** 包内唯一 id，建议等于目录名 */
  id: string;
  kind: PluginKind;
  apiVersion: typeof PLUGIN_API_VERSION;
  version: string;
  name: string;
  description?: string;
  /**
   * 品种 slug，**agent 的唯一键**（一个品种 = 一个 agent）。
   * `tabby` / `british-shorthair` / `siamese` / `ragdoll` / `maine-coon` / `birman`。
   * 重复安装同一品种时加载器拒绝后装的那只，除非带 scope 前缀（@scope/tabby）。
   */
  breed?: string;
  /**
   * cron 表达式，仅 agent 使用，**可选**。
   *
   * 一只猫的触发器可以是复数（记者猫三个班次 + 手动），也可以一个固定 cron 都没有
   * （邮差的班次由 `site.md` 的投递时刻生成）。单值字段表达不了这两种情况，
   * 所以触发器以 `agent.md` 的 `triggers` 为准；这里只是给「单班次插件」的便捷声明。
   */
  cron?: string;
  /** 声明的能力，安装时展示给用户。语法见 permissions.ts */
  permissions: string[];
  /** 插件入口（相对路径） */
  entry?: string;
  /** panel 类的 iframe 页面（相对路径，sandbox 加载） */
  panel?: string;
}

export interface ManifestIssue {
  field: string;
  message: string;
}

export type ManifestResult =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; issues: ManifestIssue[] };

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const BREED_PATTERN = /^(@[a-z0-9-]+\/)?[a-z0-9][a-z0-9-]*$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const KINDS: readonly PluginKind[] = ['action', 'agent', 'panel', 'deliverer'];

/**
 * 清单校验。刻意不依赖 zod：SDK 要给插件作者装在本地跑，依赖越少越好，
 * 而且内核侧用的是同一个函数，保证「作者本地校验通过 = 内核校验通过」。
 */
export function validateManifest(input: unknown): ManifestResult {
  const issues: ManifestIssue[] = [];

  if (typeof input !== 'object' || input === null) {
    return { ok: false, issues: [{ field: '*', message: '清单必须是对象' }] };
  }
  const raw = input as Record<string, unknown>;

  const id = raw.id;
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    issues.push({ field: 'id', message: '必须是 kebab-case 小写字母数字，如 rss-fetch' });
  }

  const kind = raw.kind;
  if (typeof kind !== 'string' || !KINDS.includes(kind as PluginKind)) {
    issues.push({ field: 'kind', message: `必须是 ${KINDS.join(' / ')} 之一` });
  }

  if (raw.apiVersion !== PLUGIN_API_VERSION) {
    issues.push({
      field: 'apiVersion',
      message: `必须是 ${PLUGIN_API_VERSION}，收到 ${String(raw.apiVersion)}`,
    });
  }

  if (typeof raw.version !== 'string' || !SEMVER_PATTERN.test(raw.version)) {
    issues.push({ field: 'version', message: '必须是 semver，如 0.1.0' });
  }

  if (typeof raw.name !== 'string' || raw.name.trim().length === 0) {
    issues.push({ field: 'name', message: '不能为空' });
  }

  if (raw.description !== undefined && typeof raw.description !== 'string') {
    issues.push({ field: 'description', message: '必须是字符串' });
  }

  // agent 必须有品种，非 agent 不得声明品种（避免类别混乱）
  if (kind === 'agent') {
    if (typeof raw.breed !== 'string' || !BREED_PATTERN.test(raw.breed)) {
      issues.push({
        field: 'breed',
        message: 'agent 必须声明品种 slug，如 tabby 或 @scope/tabby',
      });
    }
    // cron 可不写（见 PluginManifest.cron 的说明）；写了就得是个非空字符串
    if (raw.cron !== undefined && (typeof raw.cron !== 'string' || raw.cron.trim().length === 0)) {
      issues.push({ field: 'cron', message: 'cron 可选，但写了就必须是非空字符串' });
    }
  } else if (raw.breed !== undefined) {
    issues.push({ field: 'breed', message: '只有 kind=agent 可以声明品种' });
  }

  if (kind === 'panel' && typeof raw.panel !== 'string') {
    issues.push({ field: 'panel', message: 'panel 必须给出 dist/panel.html 相对路径' });
  }

  if (!Array.isArray(raw.permissions)) {
    issues.push({ field: 'permissions', message: '必须是数组（可为空数组）' });
  } else if (raw.permissions.some((p) => typeof p !== 'string')) {
    issues.push({ field: 'permissions', message: '每个权限项必须是字符串' });
  }

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, manifest: raw as unknown as PluginManifest };
}
