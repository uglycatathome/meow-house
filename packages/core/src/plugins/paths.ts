import path from 'node:path';

/**
 * 清单里的相对路径 → 插件目录内的绝对文件。
 *
 * 面板与投递器都要按清单里的一个路径去读盘（前者托管静态资源，后者打包入口），
 * 所以这段判断只能有一份：两边各写一遍，迟早出现「面板拦住了、投递器放行了」。
 *
 * 拒绝：空串、绝对路径、盘符、任何 `..` 段、点文件。都不是洁癖——路径一旦能外跳，
 * 「按清单读一个文件」就成了任意文件读取。
 */
export function resolvePluginFile(dir: string, rel: string, field: string): string {
  const normalized = rel.replace(/\\/g, '/').trim();
  if (!normalized) throw new Error(`${field} 字段不能为空`);
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`${field} 必须是插件目录内的相对路径，收到 ${rel}`);
  }
  const segments = normalized.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))) {
    throw new Error(`${field} 路径不允许空段、点段或隐藏文件：${rel}`);
  }
  const abs = path.resolve(dir, normalized);
  const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
  if (abs !== dir && !abs.startsWith(prefix)) {
    throw new Error(`${field} 路径跑出了插件目录：${rel}`);
  }
  return abs;
}
