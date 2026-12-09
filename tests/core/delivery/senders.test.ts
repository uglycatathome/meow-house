import { createServer, type Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { ResolvedDeliverer } from '../../../packages/core/src/config/deliverers.ts';
import { DeliveryDeferredError } from '../../../packages/core/src/delivery/outbox.ts';
import { sendWithDeliverer } from '../../../packages/core/src/delivery/senders.ts';

interface Captured {
  body: string;
  url?: string;
}

async function startJsonServer(
  reply: (captured: Captured) => { status?: number; json?: unknown; raw?: string },
): Promise<{ server: Server; baseUrl: string; calls: Captured[] }> {
  const calls: Captured[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      const captured = { body: raw, url: req.url };
      calls.push(captured);
      const out = reply(captured);
      res.statusCode = out.status ?? 200;
      res.setHeader('content-type', 'application/json');
      res.end(out.raw ?? JSON.stringify(out.json ?? { code: 0 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, baseUrl: `http://127.0.0.1:${port}`, calls };
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

const message = { title: 'meow-house 日报 2026-11-14', markdown: '# 日报\n\n内容' };

function webhook(url: string, format: 'markdown' | 'json' = 'markdown'): ResolvedDeliverer {
  return { id: 'hook', type: 'webhook', enabled: true, options: { url, format } };
}

function serverchan(baseUrl: string): ResolvedDeliverer {
  return {
    id: 'wechat',
    type: 'serverchan',
    enabled: true,
    options: { sendkey: 'SCT_TEST_KEY', baseUrl },
  };
}

describe('sendWithDeliverer / webhook', () => {
  it('markdown 格式发 text 字段，json 格式发 markdown 字段', async () => {
    const fake = await startJsonServer(() => ({ json: {} }));
    await sendWithDeliverer(webhook(fake.baseUrl), 'https://example.com/target', message);
    await sendWithDeliverer(webhook(fake.baseUrl, 'json'), 'https://example.com/target', message);

    expect(JSON.parse(fake.calls[0]!.body)).toEqual({ title: message.title, text: message.markdown });
    expect(JSON.parse(fake.calls[1]!.body)).toEqual({ title: message.title, markdown: message.markdown });
    await close(fake.server);
  });

  it('HTTP 非 2xx 直接抛错（普通失败，可重试）', async () => {
    const fake = await startJsonServer(() => ({ status: 500, raw: 'boom' }));
    await expect(sendWithDeliverer(webhook(fake.baseUrl), 'https://example.com/target', message)).rejects.toThrow(
      'Webhook 发送失败: 500',
    );
    await close(fake.server);
  });
});

describe('sendWithDeliverer / serverchan', () => {
  it('code=0 才算成功；错误码抛普通错误', async () => {
    const ok = await startJsonServer(() => ({ json: { code: 0 } }));
    await expect(sendWithDeliverer(serverchan(ok.baseUrl), '微信', message)).resolves.toBeUndefined();
    // sendkey 进 URL，标题与正文进表单
    expect(ok.calls[0]!.url).toBe('/SCT_TEST_KEY.send');
    expect(ok.calls[0]!.body).toContain('title=meow-house');
    await close(ok.server);

    const bad = await startJsonServer(() => ({ json: { code: 40001, message: 'bad key' } }));
    await expect(sendWithDeliverer(serverchan(bad.baseUrl), '微信', message)).rejects.toThrow(/code 40001/);
    await close(bad.server);
  });

  it('额度用完（40004）抛 DeliveryDeferredError，不烧重试次数', async () => {
    const fake = await startJsonServer(() => ({ json: { code: 40004, message: '今日额度用完' } }));
    await expect(sendWithDeliverer(serverchan(fake.baseUrl), '微信', message)).rejects.toBeInstanceOf(
      DeliveryDeferredError,
    );
    await close(fake.server);
  });

  it('文案里带「额度」也按推迟处理（不同渠道用词不一样）', async () => {
    const fake = await startJsonServer(() => ({ json: { code: 90001, message: 'quota exceeded' } }));
    await expect(sendWithDeliverer(serverchan(fake.baseUrl), '微信', message)).rejects.toBeInstanceOf(
      DeliveryDeferredError,
    );
    await close(fake.server);
  });

  it('非 JSON 回包按成功处理（无法判断就别丢信）', async () => {
    const fake = await startJsonServer(() => ({ raw: 'OK' }));
    await expect(sendWithDeliverer(serverchan(fake.baseUrl), '微信', message)).resolves.toBeUndefined();
    await close(fake.server);
  });
});
