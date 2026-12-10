import { ctx } from '@meow-house/sdk';

export default async function run() {
  // 定时触发只发「已到计划时间」的；只有 manual（控制台手动点、调试）才忽略计划时间，
  // 否则在 08:00 之外手动跑一次邮差会什么都发不出去。
  // catchup（整点漏跑后的兜底补跑）必须按计划时间走——2026-11-24 用 manual 补跑，
  // 把四天后的周报一起发了出去。
  const dueOnly = ctx.trigger !== 'manual';
  const batches = await ctx.outbox.pending({ dueOnly });
  let sent = 0;
  let failed = 0;
  let deferred = 0;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  for (const batch of batches as Array<{ id: string }>) {
    let ok = false;
    let lastError = '';
    for (let attempt = 0; attempt < 3 && !ok; attempt += 1) {
      try {
        await ctx.outbox.deliver(batch.id);
        ok = true;
      } catch (error) {
        lastError = String(error);
        // 渠道临时不可用（Server酱 当日额度用完）：立刻停手，留给下一班，别连打三次
        if (lastError.includes('DEFERRED:')) break;
        await sleep(2000 * (attempt + 1));
      }
    }
    if (ok) {
      sent += 1;
      console.log(`已发送：${batch.id}`);
    } else if (lastError.includes('DEFERRED:')) {
      deferred += 1;
      console.log(`已推迟：${batch.id}（${lastError.replace('DEFERRED:', '').trim()}）`);
    } else {
      failed += 1;
      await ctx.log(`发送失败 ${batch.id}: ${lastError}`);
    }
  }
  console.log(`发送完成：成功 ${sent}，失败 ${failed}，推迟 ${deferred}`);
  return { sent, failed, deferred };
}
