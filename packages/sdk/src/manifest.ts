/**
 * 插件契约。**这个文件是第三方唯一的编程面**，改动要走 apiVersion 升版 + 弃用窗口，
 * 不允许内核单方面破约。
 *
 * | apiVersion | 状态 | 差别 |
 * | --- | --- | --- |
 * | 1 | 弃用中（仍接受，**0.3.0 起拒绝**） | 猫的「房间 / 招呼语 / 自我介绍」只能由房主在 `web/cat-copy.js` 里写 |
 * | 2 | 当前 | 猫可以在清单里自带 `copy` 与 `portrait`，装进任何一座小屋都不用改宿主的文件 |
 *
 * v1 之所以还在：已经装出去的插件不能因为内核升版就停止工作。但它会拿到一条
 * 「请升到 v2」的提示——弃用窗口是**可预期**的，不是永久兼容。
 *
 * 那个「0.3.0」不是一个说法，是 {@link PLUGIN_API_DEPRECATIONS} 里的一条数据，
 * 并且有一条测试盯着它（见 `tests/plugin/manifests.test.ts`）：内核版本一旦升到
 * `removedIn`，测试会要求把 v1 从 {@link SUPPORTED_PLUGIN_API_VERSIONS} 里删掉。
 * 换句话说，**到点不翻会红**，而不是靠下一个人记得。
 */

export const PLUGIN_API_VERSION = 2;

/**
 * 内核现在**接受**的版本集合。顺序即「从旧到新」，升版时往末尾加。
 *
 * 删是允许的，但只有一条路：走 {@link PLUGIN_API_DEPRECATIONS} 的 `removedIn`。
 * 直接删等于单方面破约——已经装出去的插件会一夜之间罢工。
 */
export const SUPPORTED_PLUGIN_API_VERSIONS = [1, 2] as const;

export type PluginApiVersion = (typeof SUPPORTED_PLUGIN_API_VERSIONS)[number];

/**
 * 一条弃用登记。
 *
 * 三个字段各有各的用处，缺一条就会变回「将来会」那种含糊说法：
 * - `since`：从哪个内核版本起开始劝升级（安装时会打印）；
 * - `removedIn`：**从哪个内核版本起不再接受**（这一条是承诺，测试盯着它）；
 * - `reason`：为什么弃用 + 迁到新版本要做什么，作者照着就能改。
 */
export interface PluginApiDeprecation {
  version: number;
  since: string;
  removedIn: string;
  reason: string;
}

/**
 * 弃用登记表。
 *
 * 0.2.0 是第一个会对外发布的版本，那时 v1 仍接受、只提示一句；0.3.0 起拒绝。
 * 给一个已发布的 minor 当期，是「弃用窗口」能叫窗口的最小值——再短就等于
 * 升版当天要求所有人改插件，再长就等于永久兼容。
 */
export const PLUGIN_API_DEPRECATIONS: readonly PluginApiDeprecation[] = [
  {
    version: 1,
    since: '0.2.0',
    removedIn: '0.3.0',
    reason:
      'v1 的猫没法自带「房间 / 招呼语 / 自我介绍」，只能由房主改 web/cat-copy.js；' +
      '把 agent.md 里加上 copy 块、清单的 apiVersion 改成 2 即可（其余字段不用动）',
  },
];

/** 某个版本的弃用登记；没登记（= 现行版本）返回 undefined。 */
export function apiDeprecation(version: number): PluginApiDeprecation | undefined {
  return PLUGIN_API_DEPRECATIONS.find((item) => item.version === version);
}

/** 四类扩展点。deliverer 二期，其余首期。 */
export type PluginKind = 'action' | 'agent' | 'panel' | 'deliverer';

/**
 * 3D 小屋的房间代号（`web/index.html` 的 `roomCodeAt` 与布局共用）。
 *
 * 它们是**产品契约的一部分**：写错一个字母，猫会被放到一个不存在的位置上，
 * 而那时没有任何报错——所以清单校验就在这里拦，别等运行时。
 */
export const SCENE_ROOMS = ['L', 'K', 'D', 'B', 'H', 'S', 'G'] as const;

/** L 客厅 / K 厨房 / D 餐厅 / B 卧室 / H 门厅 / S 书房 / G 阳光房 */
export type SceneRoom = (typeof SCENE_ROOMS)[number];

/**
 * 猫在 3D 小屋里的自我介绍（apiVersion 2 起可由插件自带）。
 *
 * 三样都可以不写，缺省按 `agent.md` 派生：
 * - `room` 缺省 = 工作间映射出来的场景房间（news-house → D 餐厅……）；
 * - `greeting` 缺省 = 一句「在忙」的通用招呼；
 * - `intro` 缺省 = 职业（`cat.role`）。
 *
 * 房主仍可在 `web/cat-copy.js` 里覆盖（整条覆盖，不逐字段合并）——
 * 「我想让这只猫住厨房」是房主的偏好，不该要求作者改插件。
 */
export interface PluginCopy {
  room?: SceneRoom;
  greeting?: string;
  intro?: string;
}

/**
 * 投递器插件（`kind: 'deliverer'`）自己的参数。
 *
 * 参数本身就是「怎么发」：内核只负责把标题、正文、收件人和配置项交过去，
 * 再用失败语义把结果翻译成投递队列的状态。所以这里只需要描述**宿主该怎么问**，
 * 不需要描述协议细节。
 */
export interface PluginDelivererSpec {
  /**
   * 配置里是否必须给一个收件地址，默认 `true`。
   *
   * `false` = 收件人由插件自己决定（固定群机器人、只推给房主本人的渠道），
   * 配置与测试发送都不再要求填 target。写 `false` 的插件要能在 target 为空时正常工作。
   */
  requiresTarget?: boolean;
}

export interface PluginManifest {
  /** 包内唯一 id，建议等于目录名 */
  id: string;
  kind: PluginKind;
  apiVersion: PluginApiVersion;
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
  /**
   * panel 类的 iframe 页面（相对路径，如 `dist/panel.html`）。
   *
   * 宿主按 `/plugins/<id>/<version>/<文件名>` 托管**这个文件所在目录**，
   * 页面在 `sandbox="allow-scripts allow-forms"` 的 iframe 里运行，只能通过
   * postMessage 白名单向宿主取数据（见 plugin-guide 的「写一个面板」）。
   */
  panel?: string;
  /** 投递器参数（仅 deliverer，apiVersion 2） */
  deliverer?: PluginDelivererSpec;
  /** 猫在 3D 小屋里的介绍（apiVersion 2，仅 agent） */
  copy?: PluginCopy;
  /**
   * 猫的立绘（apiVersion 2，仅 agent）。**文件名固定 `portrait.webp`**，放在插件目录里。
   *
   * 为什么固定名字：首页按扩展名决定 MIME，改名就得同步改 web 的路径约定；
   * 一个常量比一条“记得同步”的注释可靠。`npm run roster` 会把它复制到
   * `web/assets/portraits/<id>.webp`——访客零 `/api` 请求的硬规则不允许运行时去插件目录取图。
   */
  portrait?: string;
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
const PORTRAIT_FILE = 'portrait.webp';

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

  const apiVersion = raw.apiVersion;
  if (
    typeof apiVersion !== 'number' ||
    !(SUPPORTED_PLUGIN_API_VERSIONS as readonly number[]).includes(apiVersion)
  ) {
    const retired = typeof apiVersion === 'number' ? apiDeprecation(apiVersion) : undefined;
    issues.push({
      field: 'apiVersion',
      // 「不再接受」和「读不懂」是两种处境：前者要给出迁移路径，后者只能让他升级内核
      message: retired
        ? `apiVersion ${retired.version} 自 ${retired.removedIn} 起不再接受：${retired.reason}`
        : `必须是 ${SUPPORTED_PLUGIN_API_VERSIONS.join(' 或 ')}，收到 ${String(apiVersion)}（当前版本 ${PLUGIN_API_VERSION}）`,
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
  // 面板是 v2 才落地的能力：v1 从未有过消费方，此刻收紧没有兼容成本。
  // 反过来放行 v1 只会让作者以为「写了 panel 就生效」，而安装时没有任何提示。
  if (kind === 'panel' && apiVersion !== 2) {
    issues.push({ field: 'apiVersion', message: 'panel 需要 apiVersion 2（面板协议随 v2 定稿）' });
  }

  // 投递器同理：它要和某个渠道的发送语义对齐（成功 / 重试 / 延后），
  // 这套语义随 v2 的 ctx 一起定稿，v1 没有可对齐的版本。
  if (kind === 'deliverer') {
    if (apiVersion !== 2) {
      issues.push({ field: 'apiVersion', message: 'deliverer 需要 apiVersion 2（投递器协议随 v2 定稿）' });
    }
    if (typeof raw.entry !== 'string' || raw.entry.trim().length === 0) {
      issues.push({ field: 'entry', message: 'deliverer 必须给出入口文件（如 main.ts）' });
    } else {
      const problem = pluginRelativePathProblem(raw.entry);
      if (problem) issues.push({ field: 'entry', message: problem });
    }
  }

  if (!Array.isArray(raw.permissions)) {
    issues.push({ field: 'permissions', message: '必须是数组（可为空数组）' });
  } else if (raw.permissions.some((p) => typeof p !== 'string')) {
    issues.push({ field: 'permissions', message: '每个权限项必须是字符串' });
  }

  checkCopy(raw, kind, apiVersion, issues);
  checkPortrait(raw, kind, apiVersion, issues);
  checkDeliverer(raw, kind, issues);

  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, manifest: raw as unknown as PluginManifest };
}

/** 只有 v2 的 agent 能自带台词；字段本身也逐项校验，别让拼错房间代号悄悄生效。 */
function checkCopy(
  raw: Record<string, unknown>,
  kind: unknown,
  apiVersion: unknown,
  issues: ManifestIssue[],
): void {
  const copy = raw.copy;
  if (copy === undefined) return;

  if (kind !== 'agent') {
    issues.push({ field: 'copy', message: '只有 kind=agent 可以写 copy' });
    return;
  }
  if (apiVersion !== 2) {
    issues.push({
      field: 'copy',
      message: 'copy 需要 apiVersion 2（v1 的猫只能由房主在 web/cat-copy.js 里写台词）',
    });
    return;
  }
  if (typeof copy !== 'object' || copy === null || Array.isArray(copy)) {
    issues.push({ field: 'copy', message: '必须是对象：{ room?, greeting?, intro? }' });
    return;
  }

  const bag = copy as Record<string, unknown>;
  const unknownKeys = Object.keys(bag).filter((key) => !['room', 'greeting', 'intro'].includes(key));
  if (unknownKeys.length > 0) {
    issues.push({ field: 'copy', message: `不认识的字段：${unknownKeys.join(', ')}` });
  }

  if (bag.room !== undefined) {
    if (typeof bag.room !== 'string' || !(SCENE_ROOMS as readonly string[]).includes(bag.room)) {
      issues.push({
        field: 'copy.room',
        message: `必须是场景房间代号之一：${SCENE_ROOMS.join(' / ')}（收到 ${String(bag.room)}）`,
      });
    }
  }
  for (const key of ['greeting', 'intro'] as const) {
    const value = bag[key];
    if (value !== undefined && (typeof value !== 'string' || value.trim().length === 0)) {
      issues.push({ field: `copy.${key}`, message: '写了就不能是空字符串' });
    }
  }
}

/** 立绘只认固定文件名：首页按扩展名取 MIME，改名就得同步改 web 的路径约定。 */
function checkPortrait(
  raw: Record<string, unknown>,
  kind: unknown,
  apiVersion: unknown,
  issues: ManifestIssue[],
): void {
  const portrait = raw.portrait;
  if (portrait === undefined) return;

  if (kind !== 'agent') {
    issues.push({ field: 'portrait', message: '只有 kind=agent 可以声明立绘' });
    return;
  }
  if (apiVersion !== 2) {
    issues.push({
      field: 'portrait',
      message: 'portrait 需要 apiVersion 2（v1 的猫只能由房主往 web/assets/portraits 放图）',
    });
    return;
  }
  if (portrait !== PORTRAIT_FILE) {
    issues.push({
      field: 'portrait',
      message: `必须写成 "${PORTRAIT_FILE}"，并把该文件放在插件目录里（收到 ${String(portrait)}）`,
    });
  }
}

/** 投递器参数：只有 deliverer 能写，字段也逐项校验（拼错就是「写了但没生效」）。 */
function checkDeliverer(raw: Record<string, unknown>, kind: unknown, issues: ManifestIssue[]): void {
  const spec = raw.deliverer;
  if (spec === undefined) return;

  if (kind !== 'deliverer') {
    issues.push({ field: 'deliverer', message: '只有 kind=deliverer 可以写 deliverer' });
    return;
  }
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) {
    issues.push({ field: 'deliverer', message: '必须是对象：{ requiresTarget? }' });
    return;
  }
  const bag = spec as Record<string, unknown>;
  const unknownKeys = Object.keys(bag).filter((key) => key !== 'requiresTarget');
  if (unknownKeys.length > 0) {
    issues.push({ field: 'deliverer', message: `不认识的字段：${unknownKeys.join(', ')}` });
  }
  if (bag.requiresTarget !== undefined && typeof bag.requiresTarget !== 'boolean') {
    issues.push({ field: 'deliverer.requiresTarget', message: '必须是布尔值' });
  }
}

/**
 * 清单里的路径字段必须是「插件目录内的相对路径」。
 *
 * 内核会按这个路径去打包 / 托管文件，所以绝对路径、盘符、`..`、点文件全部拒掉——
 * 拒绝的理由不是洁癖：`entry: '../../etc/passwd'` 一旦放行，插件就拿到了插件目录之外的读权。
 *
 * 返回 `null` = 合法；返回字符串 = 给作者看的说明。
 */
export function pluginRelativePathProblem(rel: string): string | null {
  const normalized = rel.replace(/\\/g, '/').trim();
  if (!normalized) return '不能为空';
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    return `必须是插件目录内的相对路径，收到 ${rel}`;
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))) {
    return `不允许空段、点段或隐藏文件：${rel}`;
  }
  return null;
}
