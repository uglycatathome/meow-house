import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CliError } from './errors.js';
import { templatesDir } from './version.js';

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** 只有文本文件做占位符替换；二进制原样复制（模板里现在没有，但别假设永远没有）。 */
const TEXT_FILE = /\.(md|json|ts|mts|js|mjs|cjs|txt|yml|yaml)$/;

export interface ScaffoldOptions {
  /** 插件 id（同时是默认目录名） */
  name: string;
  /** 显示名，默认与 id 相同 */
  title?: string;
  /** 目标目录，默认相对 cwd 的 `<id>` */
  dir?: string;
  cwd?: string;
  force?: boolean;
  template?: string;
}

export interface ScaffoldResult {
  id: string;
  title: string;
  dir: string;
  files: string[];
}

/** id 是插件在 lock 里的键，也是频道权限里的名字，所以只允许 kebab-case。 */
export function normalizeId(input: string): string {
  const id = input.trim().toLowerCase();
  if (!ID_PATTERN.test(id)) {
    throw new CliError(`插件 id 只能是小写字母 / 数字 / 连字符：收到 "${input}"（例：hello-cat）`);
  }
  return id;
}

async function walk(dir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await walk(path.join(dir, entry.name), rel)));
    else files.push(rel);
  }
  return files;
}

async function isEmptyDir(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length === 0;
  } catch {
    return false;
  }
}

/**
 * `meow new`：从随包发布的模板复制一份，替换 id 与显示名。
 *
 * 为什么模板放在 CLI 包里而不是仓库根的 `templates/`：发布之后用户机器上没有仓库，
 * 而 `meow new` 恰恰是最需要「离线可用」的那条命令。
 */
export async function scaffold(options: ScaffoldOptions): Promise<ScaffoldResult> {
  const id = normalizeId(options.name);
  const title = (options.title ?? id).trim() || id;
  const cwd = options.cwd ?? process.cwd();
  const templateDir = path.join(templatesDir(), options.template ?? 'hello-cat');
  const dir = path.resolve(cwd, options.dir ?? id);

  try {
    await stat(templateDir);
  } catch {
    throw new CliError(`模板不存在：${templateDir}（把 CLI 包重新装一遍）`);
  }

  let existed = false;
  try {
    await stat(dir);
    existed = true;
  } catch {
    existed = false;
  }
  if (existed) {
    const empty = await isEmptyDir(dir);
    if (!empty && !options.force) {
      throw new CliError(`目标目录非空：${dir}（确认要覆盖请加 --force）`);
    }
  }

  await mkdir(dir, { recursive: true });
  await cp(templateDir, dir, { recursive: true, force: true });

  const files = await walk(dir);
  for (const rel of files) {
    if (!TEXT_FILE.test(rel)) continue;
    const file = path.join(dir, rel);
    const text = await readFile(file, 'utf8');
    if (!text.includes('{{')) continue;
    await writeFile(file, text.replaceAll('{{id}}', id).replaceAll('{{title}}', title), 'utf8');
  }

  return { id, title, dir, files };
}
