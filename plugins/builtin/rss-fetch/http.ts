import { setDefaultResultOrder } from 'node:dns';
import { setDefaultAutoSelectFamily } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * VM 没有 IPv6 出口，但 a.jiemian.com 这类站同时返回 AAAA：Node 的 happy eyeballs
 * 会去试 IPv6，直接 ETIMEDOUT（实测 250~450ms 就失败）。
 * 只设结果顺序不够（autoSelectFamily 会忽略它），必须把并发拨号关掉、只用 IPv4。
 */
setDefaultResultOrder('ipv4first');
setDefaultAutoSelectFamily(false);

const UA = 'mimi-house/0.2';

/** 重试前的等待：不是礼貌问题，是让 DNS 负缓存/连接状态有时间恢复 */
const RETRY_DELAY_MS = 1000;

/** HTTP 状态码错误是确定性的（404/403），重试没有意义，直接判失败 */
class HttpStatusError extends Error {}

async function request(url: string, headers: Record<string, string>): Promise<string> {
  const response = await fetch(url, {
    headers: { 'user-agent': UA, ...headers },
    signal: AbortSignal.timeout(20000),
    redirect: 'follow',
  });
  if (!response.ok) throw new HttpStatusError(`HTTP ${response.status}`);
  return response.text();
}

/**
 * 抓一个 URL，网络层错误重试一次。
 *
 * VM 出口（新加坡）对部分国内站点会随机连接 reset 或超时：2026-11-26 在真实子进程环境
 * 连测三次，每次挂的源都不一样（tmtpost / jiemian / oschina / pbc.gov.cn 轮流），
 * 同一 URL 隔几秒重试多半就通。4xx/5xx 不重试——那是端点变了或反爬，再试也是白费 20 秒。
 */
export async function fetchText(url: string, headers: Record<string, string> = {}): Promise<string> {
  try {
    return await request(url, headers);
  } catch (error) {
    if (error instanceof HttpStatusError) throw error;
    // 立刻重试等于白试：连接被 reset 时第二次握手也可能失败，DNS 刚返回 NXDOMAIN
    // 时 3ms 后再问还是同一个答案（2026-11-26 实测 rsshub 镜像整站 ENOTFOUND）。
    // 隔一秒再试，才轮到「同一 URL 隔几秒就通」这条经验生效。
    await delay(RETRY_DELAY_MS);
    return request(url, headers);
  }
}
