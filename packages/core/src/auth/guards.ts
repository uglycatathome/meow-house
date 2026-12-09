import type {} from '@fastify/cookie';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { SessionStore } from './sessions.js';
import type { Role } from './types.js';

/**
 * 会话 Cookie 名。
 * 老仓叫 `mimi_sid`，**故意不改**：改了所有已登录用户当场掉线，
 * 而这个名字本身不带任何家庭信息，没必要为此制造一次全员重新登录。
 */
export const SESSION_COOKIE = 'mimi_sid';

export interface RequestUser {
  username: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: RequestUser;
  }
}

/** 挂在 `preHandler`：有票就把用户塞进 req，没票也放行（由各路由自己决定要不要 401）。 */
export function attachUser(sessions: SessionStore) {
  return async (req: FastifyRequest, _reply: FastifyReply): Promise<void> => {
    const sid = req.cookies[SESSION_COOKIE];
    if (!sid) return;
    const session = sessions.read(sid);
    if (session) req.user = { username: session.username, role: session.role };
  };
}

export async function requireUser(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.user) {
    await reply.code(401).send({ error: 'unauthorized' });
  }
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.user) {
    await reply.code(401).send({ error: 'unauthorized' });
    return;
  }
  if (req.user.role !== 'admin') {
    await reply.code(403).send({ error: 'forbidden' });
  }
}
