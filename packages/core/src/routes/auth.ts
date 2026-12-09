import type {} from '@fastify/cookie';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { SessionStore } from '../auth/sessions.js';
import { SESSION_COOKIE, requireUser } from '../auth/guards.js';
import { verifyPassword } from '../auth/passwords.js';
import type { ConfigStore } from '../config/configStore.js';

/**
 * 登录失败计数。**按「IP + 用户名」记**，不按 IP 单记：
 * 同一出口（家里路由器）下有人输错，不该把别人一起锁死；而只按用户名记，
 * 攻击者换名字就能绕过。两个一起才是既有用又不过度伤人的粒度。
 */
const failures = new Map<string, { count: number; until: number }>();

const LOCK_MS = 60 * 1000;
const MAX_FAILURE_ENTRIES = 1000;

function pruneFailures(now: number): void {
  if (failures.size <= MAX_FAILURE_ENTRIES) return;
  for (const [key, item] of failures) {
    if (item.until > 0 && item.until <= now) failures.delete(key);
  }
}

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
});

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: { config: ConfigStore; sessions: SessionStore },
): void {
  app.post(
    '/api/auth/login',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const body = loginSchema.parse(req.body);
      const lockKey = `${req.ip}:${body.username}`;

      const lock = failures.get(lockKey);
      if (lock && lock.until > Date.now()) {
        return reply.code(429).send({ error: 'too-many-attempts' });
      }

      const user = deps.config.getUsers().find((u) => u.username === body.username && u.status === 'active');
      if (!user || !verifyPassword(body.password, user.password)) {
        const now = Date.now();
        pruneFailures(now);
        const next = { count: (lock?.count ?? 0) + 1, until: 0 };
        // 连错 5 次锁 1 分钟：够挡住手滑的暴力试，又不至于让人打不开自己的家
        if (next.count >= 5) next.until = now + LOCK_MS;
        failures.set(lockKey, next);
        return reply.code(401).send({ error: 'invalid-credentials' });
      }

      failures.delete(lockKey);
      const { sid } = await deps.sessions.create({ username: user.username, role: user.role });
      reply.setCookie(SESSION_COOKIE, sid, {
        httpOnly: true,
        sameSite: 'lax',
        // 生产必须走 https；本地 http 调试时 secure 会让 Cookie 直接不下发
        secure: process.env.NODE_ENV === 'production',
        path: '/',
        maxAge: 7 * 24 * 3600,
      });
      return { username: user.username, display_name: user.display_name, role: user.role };
    },
  );

  app.post('/api/auth/logout', async (req, reply) => {
    const sid = req.cookies[SESSION_COOKIE];
    if (sid) await deps.sessions.destroy(sid);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', { preHandler: requireUser }, async (req) => {
    const user = deps.config.getUsers().find((u) => u.username === req.user!.username);
    return {
      username: req.user!.username,
      role: req.user!.role,
      display_name: user?.display_name ?? req.user!.username,
    };
  });
}
