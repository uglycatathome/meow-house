import { ctx, renderDigest } from '@meow-house/sdk';

interface Batch {
  username: string;
  deliverer: string;
  target: string;
  channels: string[];
  items: Array<{ channel: string; title: string; titleZh?: string; advice: string; why: string; link: string }>;
}

/**
 * 一天一份，送达时刻由用户在「配置 → 站点」设定（site.md 的 delivery.daily，默认 08:00）。
 *
 * 空报和有料同一时刻发出，没有「等等看还有没有料」的窗口——那个窗口会让消息在用户
 * 没订阅的时间到达。送出去之后当天晚到的料不补发，留在频道里等明天的候选池
 * （`subs-collect` 的 24 小时窗口会带上它）。
 */

function shanghaiDate(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function digestDeliverAt(date: string, hour: number, minute = 0): string {
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  return new Date(`${date}T${hh}:${mm}:00+08:00`).toISOString();
}

export default async function run() {
  const batches = (ctx.input ?? []) as Batch[];
  const date = shanghaiDate();
  // 送达时刻只有一个来源：用户在站点配置里设的那一个。调度器读同一份配置生成 cron，
  // 两边对不上就会出现「入队了却要等下一班」的情况。
  const { hour, minute } = await ctx.config.dailyDelivery();
  const deliverAt = digestDeliverAt(date, hour, minute);
  let created = 0;
  let replaced = 0;
  let deferred = 0;

  for (const batch of batches) {
    // 0 条也要发：订阅者需要知道「今天确实没有值得关注的信息」，
    // 否则会以为服务停了。空报和有料一样走 08:00。
    const items = batch.items ?? [];
    const plannedAt = deliverAt;
    const id = `${date}-${batch.username}`;
    // id 带日期：同一天重跑是幂等的，不会重复投递
    const payload = {
      username: batch.username,
      deliverer: batch.deliverer,
      target: batch.target,
      // 这是「发出去的产品」，不是内容分类——内容分类已经在正文里标了
      channels: ['daily-digest'],
      itemCount: items.length,
    };
    const current = await ctx.outbox.get(id);

    if (!current) {
      const result = await ctx.outbox.enqueue({ ...payload, id, markdown: renderDigest(date, items), deliverAt: plannedAt });
      if (result.created) created += 1;
      continue;
    }

    // 已经发过有料的，或这次仍然是空的：不动（原有幂等行为）
    if (current.itemCount > 0 || items.length === 0) continue;

    // 今天的报纸已经送出去了（空报也算送出）：**不再补发第二封**。
    // 晚到的料留在频道里，subs-collect 的 24 小时窗口会在明天 04:30 把它带进候选池——
    // 一天一封、什么时候发就是什么时候的内容，收件人不用在一小时里读两封互相打脸的信。
    if (current.status !== 'pending' && current.status !== 'failed') {
      deferred += 1;
      continue;
    }

    // 还排在队里（计划时间没到，或者上一班投递失败）：原地替换，一天仍然只发一封。
    // 沿用队里那封的计划时间，不要退回已经过去的点（手动重跑时队列里那封可能已过点，
    // 这时用 now 更合理——但 08:00 之前的正常路径不会走到这里）。
    const result = await ctx.outbox.enqueueOrReplace({
      ...payload,
      id,
      markdown: renderDigest(date, items),
      deliverAt: current.deliverAt || plannedAt,
    });
    if (result.replaced) replaced += 1;
    else if (result.created) created += 1;
  }

  console.log(
    `日报入队：新建 ${created} 份、替换 ${replaced} 份、顺延 ${deferred} 份；计划 ${deliverAt} 送达`,
  );
  return { created, replaced, deferred, deliverAt };
}
