import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { resolvePluginRoots, readManifestFile, verifyLock } from '@meow-house/sdk';
import { CliError } from './errors.js';

/**
 * `meow doctor`：给一座现有的小屋做体检。
 *
 * 只做**只读**检查：所有项都是「存在吗、一致吗、能不能启动」，不改任何文件。
 * 之所以值得有：内核启动时只报 exit 1 + 一行原因，而「为什么起不来」往往是三件事
 * 叠在一起（配置缺一份、插件被改过、lock 没重算）。体检把它们一次性摊开。
 */

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorResult {
  root: string;
  ok: boolean;
  checks: Check[];
}

/** 内核读的七份配置。缺哪份，哪块功能就静默不工作——所以逐份点名。 */
const CONFIG_FILES = [
  'channels.md',
  'providers.md',
  'site.md',
  'sources.md',
  'subscriptions.md',
  'users.md',
  'deliverers.md',
];

async function exists(target: string): Promise<boolean> {
  return (await stat(target).catch(() => null)) !== null;
}

async function checkConfig(root: string): Promise<Check[]> {
  const dir = path.join(root, 'config');
  if (!(await exists(dir))) {
    return [
      {
        id: 'config.dir',
        label: '配置目录',
        status: 'fail',
        detail: `${dir} 不存在——先 cp config-example/*.md config/`,
      },
    ];
  }
  const missing: string[] = [];
  for (const file of CONFIG_FILES) {
    if (!(await exists(path.join(dir, file)))) missing.push(file);
  }
  return [
    {
      id: 'config.files',
      label: '配置七件套',
      status: missing.length === 0 ? 'ok' : missing.length === CONFIG_FILES.length ? 'fail' : 'warn',
      detail:
        missing.length === 0
          ? `7 份都在 ${dir}`
          : `缺 ${missing.join(' / ')}（缺的那块功能不会工作，其余照常）`,
    },
  ];
}

async function checkData(root: string, deep: boolean): Promise<Check[]> {
  const dir = path.join(root, 'data');
  if (!(await exists(dir))) {
    return [{ id: 'data.dir', label: '数据目录', status: 'warn', detail: `${dir} 不存在（第一次跑班时创建）` }];
  }
  const checks: Check[] = [{ id: 'data.dir', label: '数据目录', status: 'ok', detail: dir }];
  if (!deep) return checks;

  const count = async (sub: string): Promise<number | null> => {
    const target = path.join(dir, sub);
    if (!(await exists(target))) return null;
    const entries = await readdir(target, { withFileTypes: true }).catch(() => []);
    return entries.filter((entry) => !entry.name.startsWith('.')).length;
  };

  const channels = await count('channels');
  const runs = await count('runs');
  checks.push({
    id: 'data.records',
    label: '数据盘点',
    status: 'ok',
    detail: `频道 ${channels ?? '（无）'} 个、运行记录 ${runs ?? 0} 份`,
  });
  return checks;
}

async function checkPlugins(root: string, options: { pluginsDir?: string; lockFile?: string }): Promise<Check[]> {
  const roots = resolvePluginRoots({
    root,
    ...(options.pluginsDir ? { pluginsDir: options.pluginsDir } : {}),
    ...(options.lockFile ? { lockFile: options.lockFile } : {}),
  });
  const targets = [roots.builtin, ...(roots.external ? [roots.external] : [])];

  const checks: Check[] = [];
  /** 两个根各自一份指纹：混成一份就等于「第三方装一个、内置门禁永远红」 */
  const ids = new Map<string, string[]>();
  for (const target of targets) {
    const label = target.kind === 'builtin' ? '内置插件' : '外挂插件';
    // 内置那份沿用原来的文案（「指纹清单」），外挂那份才带前缀：
    // 单根时输出与 P8 之前逐字一致，排障脚本不用改
    const lockLabel = target.kind === 'builtin' ? '指纹清单' : '外挂插件指纹清单';
    if (!(await exists(target.dir))) {
      // 内置目录缺了是真问题；外挂目录缺了多半是「这个卷还没挂/还没装东西」
      checks.push({
        id: `plugins.dir.${target.kind}`,
        label: `${label}目录`,
        status: target.kind === 'builtin' ? 'fail' : 'warn',
        detail: `${target.dir} 不存在${target.kind === 'external' ? '（MEOW_PLUGINS_DIR 指错了？）' : ''}`,
      });
      continue;
    }
    const entries = await readdir(target.dir, { withFileTypes: true });
    const dirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'));
    for (const dir of dirs) {
      const list = ids.get(dir.name) ?? [];
      list.push(target.dir);
      ids.set(dir.name, list);
    }

    // 清单体检：lock 只管「内容指纹对不对」，管不了「清单本身能不能读」。
    // 缺清单 / 清单写坏 / 声明的入口不存在，内核会把插件静默跳过——这正是最难查的一类。
    const issues: string[] = [];
    const kinds = new Map<string, number>();
    for (const dir of dirs) {
      const dirPath = path.join(target.dir, dir.name);
      const read = await readManifestFile(dirPath);
      if (read.error) {
        issues.push(`${dir.name}: ${read.error}`);
        continue;
      }
      if (!read.manifest) {
        issues.push(`${dir.name}: 缺少 plugin.json（内核不会加载它）`);
        continue;
      }
      kinds.set(read.manifest.kind, (kinds.get(read.manifest.kind) ?? 0) + 1);
      if (read.manifest.id !== dir.name) {
        issues.push(`${dir.name}: 清单 id 是 ${read.manifest.id}，与目录名不一致`);
      }
      const declared = read.manifest.entry ?? read.manifest.panel;
      if (declared) {
        const field = read.manifest.entry ? 'entry' : 'panel';
        if (!(await exists(path.join(dirPath, declared)))) {
          issues.push(`${dir.name}: 清单声明的 ${field} 不存在（${declared}）`);
        }
      }
    }
    const summary = [...kinds.entries()].map(([kind, count]) => `${kind} ${count}`).join(' / ');
    checks.push({
      id: `plugins.manifests.${target.kind}`,
      label: `${label}清单`,
      status: issues.length > 0 ? 'fail' : 'ok',
      detail:
        issues.length > 0
          ? `${issues.length} 个插件有问题：\n    - ${issues.join('\n    - ')}`
          : `${dirs.length} 个都可加载${summary ? `（${summary}）` : ''}`,
    });

    const check = await verifyLock(target.dir, target.lockFile);
    if (!check) {
      checks.push({
        id: `plugins.lock.${target.kind}`,
        label: lockLabel,
        status: 'warn',
        detail: `没有 ${target.lockFile}——${
          target.kind === 'external'
            ? '还没装过第三方插件（正常），装完 meow plugin add 会写'
            : '开发环境可以没有，部署环境必须有（npm run lock）'
        }`,
      });
      continue;
    }
    const problems = check.problems;
    if (problems.length > 0) {
      checks.push({
        id: `plugins.lock.${target.kind}`,
        label: lockLabel,
        status: 'fail',
        detail: `与磁盘不一致（启动会拒绝）：\n    - ${problems.join('\n    - ')}`,
      });
      continue;
    }
    checks.push({
      id: `plugins.lock.${target.kind}`,
      label: lockLabel,
      status: check.missing.length > 0 ? 'warn' : 'ok',
      detail:
        check.missing.length === 0
          ? `${dirs.length} 个插件与 lock 一致`
          : `lock 里有 ${check.missing.length} 个插件不在目录里（卸载了？相关猫会报错）：${check.missing.join('；')}`,
    });
  }

  // 同 id 出现在两个根里：内核会拒绝启动，这里提前说清是哪两条路径
  const clashes = [...ids.entries()].filter(([, list]) => list.length > 1);
  checks.push(
    clashes.length === 0
      ? { id: 'plugins.duplicates', label: '插件 id 唯一', status: 'ok', detail: `${ids.size} 个 id，两两不重名` }
      : {
          id: 'plugins.duplicates',
          label: '插件 id 唯一',
          status: 'fail',
          detail: `跨根同 id（启动会拒绝）：\n    - ${clashes
            .map(([id, list]) => `${id}：${list.join(' 与 ')}`)
            .join('\n    - ')}`,
        },
  );

  return checks;
}

async function checkRuntime(): Promise<Check> {
  const major = Number(process.versions.node.split('.')[0]);
  return {
    id: 'runtime.node',
    label: 'Node 版本',
    status: major >= 22 ? 'ok' : 'warn',
    detail: `v${process.versions.node}${major >= 22 ? '' : '（内核要求 >= 22）'}`,
  };
}

export interface DoctorOptions {
  root: string;
  deep?: boolean;
  pluginsDir?: string;
  lockFile?: string;
}

export async function doctor(options: DoctorOptions): Promise<DoctorResult> {
  const root = path.resolve(options.root);
  if (!(await exists(root))) throw new CliError(`房根不存在：${root}`);

  const checks: Check[] = [
    { id: 'root', label: '房根', status: 'ok', detail: root },
    await checkRuntime(),
    ...(await checkConfig(root)),
    ...(await checkData(root, options.deep ?? false)),
    ...(await checkPlugins(root, options)),
  ];

  // 名册只对「带 web/ 的检出」有意义：部署镜像里也有一份，缺了 3D 首页会退回演示猫
  const roster = path.join(root, 'web', 'roster.json');
  if (await exists(path.join(root, 'web'))) {
    const ok = await exists(roster);
    checks.push({
      id: 'web.roster',
      label: '首页名册',
      status: ok ? 'ok' : 'warn',
      detail: ok ? path.relative(root, roster) : `缺 ${path.relative(root, roster)}（跑 npm run roster）`,
    });
  }

  return { root, ok: checks.every((item) => item.status !== 'fail'), checks };
}

/** `--json` 用：把检查结果压成一行行，方便脚本读。 */
export function formatDoctor(result: DoctorResult): string {
  const icon = (status: CheckStatus): string => (status === 'ok' ? '✓' : status === 'warn' ? '!' : '✗');
  return result.checks.map((item) => `${icon(item.status)} ${item.label}：${item.detail}`).join('\n');
}
