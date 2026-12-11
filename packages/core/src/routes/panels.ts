import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { requireAdmin } from '../auth/guards.js';
import type { PanelRegistry } from '../plugins/panels.js';

/**
 * 面板插件的两条路由。
 *
 * | 路由 | 给谁 | 为什么长这样 |
 * | --- | --- | --- |
 * | `GET /api/panels` | 控制台/技能书架 | 只回元数据，不泄露插件目录的绝对路径 |
 * | `GET /plugins/<id>/<version>/<path>` | 面板 iframe | **URL 里带版本**：换内容必须换 URL，否则老浏览器永远拿旧面板 |
 *
 * 两条都只对管理员开放：装一个面板 = 让它以查看者的会话读白名单接口，
 * 面板代码不该对访客暴露，也不该让会员装的面板读到管理面。
 */
export function registerPanelRoutes(app: FastifyInstance, deps: { panels: PanelRegistry }): void {
  app.get('/api/panels', { preHandler: requireAdmin }, async () => ({
    panels: deps.panels.list().map((panel) => ({
      id: panel.id,
      name: panel.name,
      version: panel.version,
      ...(panel.description ? { description: panel.description } : {}),
      url: panel.url,
    })),
  }));

  app.get('/plugins/:id/:version/*', { preHandler: requireAdmin }, async (request, reply) => {
    const params = request.params as { id: string; version: string; '*': string };
    const panel = deps.panels.get(params.id);
    // 版本不符也当成 404：那是「换过内容但 URL 没换」，旧 URL 不该继续可读
    if (!panel || panel.version !== params.version) {
      return reply.code(404).send({ error: 'not-found' });
    }

    const relative = safeRelative(params['*']);
    if (!relative) return reply.code(404).send({ error: 'not-found' });

    const file = path.join(panel.assetDir, relative);
    // 双保险：路径前缀过后还要过 symlink 这一关（插件包里带一个指向屋外的链接）
    const inside = await isInside(panel.assetDir, file);
    if (!inside) return reply.code(404).send({ error: 'not-found' });

    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) return reply.code(404).send({ error: 'not-found' });

    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Type', mimeType(file));
    reply.header('Content-Length', info.size);
    if (file.endsWith('.html')) {
      // 面板只允许被本屋嵌；不设脚本 CSP，作者常用内联脚本（沙箱负责隔离源）
      reply.header('Content-Security-Policy', "frame-ancestors 'self'");
    }
    return reply.send(createReadStream(file));
  });
}

/**
 * 只接受普通的相对路径段。`..` / 空段 / 点文件一律拒——
 * 静态托管的根来自插件清单，路径一旦能外跳就是任意文件读取。
 */
function safeRelative(raw: string): string | null {
  if (!raw) return null;
  const normalized = raw.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))) {
    return null;
  }
  return segments.join('/');
}

/** 解析软链接后再比一次前缀：符号链接可以让「看起来在目录内」的路径指向屋外。 */
async function isInside(root: string, file: string): Promise<boolean> {
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (file !== root && !file.startsWith(prefix)) return false;
  try {
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(file)]);
    const realPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
    return realFile === realRoot || realFile.startsWith(realPrefix);
  } catch {
    return false;
  }
}

/**
 * 面板会带自己的 js/css/图片/字体。这层只需要「别把 html 当 json 发」，
 * 所以用一张小表而不是引一个 mime 依赖——静态站已经由 @fastify/static 管，
 * 这里只服务插件目录，扩展名集合是可控的。
 */
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
};

function mimeType(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}
