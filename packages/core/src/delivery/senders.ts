import nodemailer from 'nodemailer';
import type { ResolvedDeliverer } from '../config/deliverers.js';
import { DeliveryDeferredError } from './outbox.js';
import type { PluginDeliverer } from './pluginDeliverer.js';

/**
 * 三种内置发送实现。**参数已经在 ConfigStore 里解过密**，这里不碰 `*_enc`。
 *
 * 每种渠道的「失败」语义不一样，这是本文件存在的理由：
 * - webhook / smtp：HTTP 非 2xx 或抛错就是失败；
 * - serverchan：出错也回 HTTP 200，真正的结果在 body.code（0 才是成功），
 *   额度问题（40004）要抛 DeliveryDeferredError 而不是普通失败，否则队列会被烧到上限。
 *
 * 第四种 `type: 'plugin'` 不在这里实现：它要起子进程，宿主能力（运行上下文、
 * 配额、失败语义）由 `pluginDeliverer.ts` 管。所以这里只留一个注入口，
 * `sendWithDeliverer` 不认识插件运行时——测试内置三种渠道时也就不会被迫造一个。
 */

export interface Message {
  title: string;
  markdown: string;
}

export interface SendDeps {
  /** 插件渠道的运行时。`type: 'plugin'` 时必须给，否则一条明确的装配错误 */
  plugin?: (deliverer: PluginDeliverer, target: string, message: Message) => Promise<void>;
}

export async function sendWithDeliverer(
  deliverer: ResolvedDeliverer,
  target: string,
  message: Message,
  deps: SendDeps = {},
): Promise<void> {
  if (!deliverer.enabled) throw new Error(`发送渠道已禁用: ${deliverer.id}`);
  switch (deliverer.type) {
    case 'smtp':
      return sendSmtp(deliverer.options, target, message);
    case 'webhook':
      return sendWebhook(deliverer.options, message);
    case 'serverchan':
      return sendServerChan(deliverer.options, message);
    case 'plugin':
      if (!deps.plugin) {
        throw new Error(
          `渠道 ${deliverer.id} 是投递器插件（${deliverer.plugin}），但这条路径没有接上插件运行时`,
        );
      }
      return deps.plugin(deliverer, target, message);
  }
}

async function sendSmtp(
  options: { host: string; port: number; secure: boolean; user: string; pass: string; from?: string },
  target: string,
  message: Message,
): Promise<void> {
  const transport = nodemailer.createTransport({
    host: options.host,
    port: options.port ?? 465,
    secure: options.secure ?? true,
    auth: { user: options.user, pass: options.pass },
  });
  await transport.sendMail({
    from: options.from ?? options.user,
    to: target,
    subject: message.title,
    text: message.markdown,
    html: `<pre style="font-family:inherit;white-space:pre-wrap">${escapeHtml(message.markdown)}</pre>`,
  });
}

async function sendWebhook(
  options: { url: string; format: 'markdown' | 'json' },
  message: Message,
): Promise<void> {
  const body =
    options.format === 'json'
      ? JSON.stringify({ title: message.title, markdown: message.markdown })
      : JSON.stringify({ title: message.title, text: message.markdown });
  const response = await fetch(options.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Webhook 发送失败: ${response.status}`);
}

async function sendServerChan(
  options: { sendkey: string; baseUrl?: string },
  message: Message,
): Promise<void> {
  const baseUrl = (options.baseUrl ?? 'https://sctapi.ftqq.com').replace(/\/$/, '');
  const response = await fetch(`${baseUrl}/${options.sendkey}.send`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title: message.title, desp: message.markdown }).toString(),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`ServerChan 发送失败: ${response.status}`);
  // Server酱 出错也回 HTTP 200，真正的结果在 body.code（0 才是成功）。
  // 只看 response.ok 会把「今日额度用完」记成 sent，那一条消息就静默丢了。
  const payload = (await response.json().catch(() => null)) as { code?: unknown; message?: unknown } | null;
  if (!payload || !('code' in payload)) return; // 非 JSON 回包，无法判断，按成功处理
  const code = Number(payload.code ?? 0);
  if (code === 0) return;
  const detail = `ServerChan 发送失败: code ${code} ${String(payload.message ?? '')}`.trim();
  const text = String(payload.message ?? '');
  if (code === 40004 || /限额|超出|额度|limit|quota/i.test(text)) {
    throw new DeliveryDeferredError(detail);
  }
  throw new Error(detail);
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
