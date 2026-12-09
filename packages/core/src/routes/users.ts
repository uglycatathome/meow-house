import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requireUser } from '../auth/guards.js';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import type { ConfigStore } from '../config/configStore.js';
import type { UserConfig } from '../config/schemas.js';

const createSchema = z.object({
  username: z.string().regex(/^[a-z0-9][a-z0-9_-]{2,31}$/),
  display_name: z.string().min(1),
  role: z.enum(['admin', 'member']).default('member'),
  password: z.string().min(8),
});

const patchSchema = z.object({
  display_name: z.string().min(1).optional(),
  role: z.enum(['admin', 'member']).optional(),
  status: z.enum(['active', 'disabled']).optional(),
  password: z.string().min(8).optional(),
});

export function registerUserRoutes(
  app: FastifyInstance,
  deps: { config: ConfigStore; onUsersChanged: () => void },
): void {
  app.get('/api/users', { preHandler: requireAdmin }, async () =>
    deps.config.getUsers().map((user) => ({
      username: user.username,
      display_name: user.display_name,
      role: user.role,
      status: user.status,
      created_at: user.created_at,
    })),
  );

  app.post('/api/users', { preHandler: requireAdmin }, async (req, reply) => {
    const body = createSchema.parse(req.body);
    if (deps.config.getUsers().some((user) => user.username === body.username)) {
      return reply.code(409).send({ error: 'username-exists' });
    }
    const user: UserConfig = {
      username: body.username,
      display_name: body.display_name,
      role: body.role,
      password: hashPassword(body.password),
      status: 'active',
      created_at: new Date().toISOString(),
    };
    await deps.config.saveUsers([...deps.config.getUsers(), user]);
    deps.onUsersChanged();
    return reply.code(201).send({ username: user.username, role: user.role, status: user.status });
  });

  app.patch('/api/users/:username', { preHandler: requireAdmin }, async (req, reply) => {
    const { username } = req.params as { username: string };
    const body = patchSchema.parse(req.body);
    const users = deps.config.getUsers();
    const index = users.findIndex((user) => user.username === username);
    if (index < 0) return reply.code(404).send({ error: 'not-found' });

    // 两条自锁保护：不能把自己降级，也不能把最后一个管理员降掉 ——
    // 否则这个家就再也进不去了（没有「找回密码」这条路）。
    if (username === req.user!.username && (body.status === 'disabled' || body.role === 'member')) {
      return reply.code(409).send({ error: 'cannot-demote-self' });
    }
    const admins = users.filter((user) => user.role === 'admin' && user.status === 'active');
    if (admins.length === 1 && admins[0]!.username === username && (body.role === 'member' || body.status === 'disabled')) {
      return reply.code(409).send({ error: 'last-admin' });
    }

    const next: UserConfig = {
      ...users[index]!,
      ...(body.display_name ? { display_name: body.display_name } : {}),
      ...(body.role ? { role: body.role } : {}),
      ...(body.status ? { status: body.status } : {}),
      ...(body.password ? { password: hashPassword(body.password) } : {}),
    };
    users[index] = next;
    await deps.config.saveUsers(users);
    deps.onUsersChanged();
    return { username: next.username, role: next.role, status: next.status };
  });

  app.post('/api/auth/password', { preHandler: requireUser }, async (req, reply) => {
    const body = z
      .object({ currentPassword: z.string().min(1), newPassword: z.string().min(8) })
      .parse(req.body);
    const users = deps.config.getUsers();
    const index = users.findIndex((user) => user.username === req.user!.username);
    if (index < 0) return reply.code(404).send({ error: 'not-found' });
    // 改密码要验旧密码：会话 Cookie 被偷时，这一关能挡住直接换掉密码把人锁在门外
    if (!verifyPassword(body.currentPassword, users[index]!.password)) {
      return reply.code(401).send({ error: 'invalid-password' });
    }
    users[index] = { ...users[index]!, password: hashPassword(body.newPassword) };
    await deps.config.saveUsers(users);
    deps.onUsersChanged();
    return { ok: true };
  });
}
