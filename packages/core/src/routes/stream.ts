import type { FastifyInstance } from 'fastify';
import type { AgentRegistry } from '../agents/registry.js';
import type { AgentStateStore } from '../agents/state.js';
import type { SseEvent, SseHub } from '../sse/hub.js';

/**
 * `/api/stream`：一条 SSE 长连接。
 *
 * 连上先推一帧 `snapshot`（所有猫的当前状态），之后只推增量。
 * 少了这一帧，刚打开的页面要等到下一班猫动起来才有内容，看起来像坏了。
 *
 * 心跳 15s：反向代理（Caddy）默认 60s 断空闲连接，没有 `: ping` 会定期被掐。
 */
export function registerStreamRoute(
  app: FastifyInstance,
  deps: { hub: SseHub; registry: AgentRegistry; state: AgentStateStore },
): void {
  app.get('/api/stream', async (req, reply) => {
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    // 一旦 hijack，Fastify 不再管这条响应，后续全部由我们自己写
    reply.hijack();

    const send = (event: SseEvent) => {
      reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };

    send({
      type: 'snapshot',
      at: new Date().toISOString(),
      data: {
        agents: deps.registry.list().map((agent) => ({
          id: agent.id,
          cat: agent.cat,
          runtime: deps.state.get(agent.id),
        })),
      },
    });

    // 订阅身份取自会话：adminOnly 的事件靠 role 过滤，所以这里必须用真身份
    const off = deps.hub.add({ userId: req.user!.username, role: req.user!.role, send });
    const heartbeat = setInterval(() => {
      reply.raw.write(`: ping ${Date.now()}\n\n`);
    }, 15000);
    heartbeat.unref();

    req.raw.on('close', () => {
      clearInterval(heartbeat);
      off();
    });

    return reply;
  });
}
