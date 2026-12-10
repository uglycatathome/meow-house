/**
 * 送达时间的时区计算。
 * 单独拆出来是为了能脱离「当前时间」做单测——跨月、跨年、当天就是周六
 * 这几种边界最容易写错，而错一次的代价是周报整整晚一周或早一周。
 */

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 中国时区的日历日（YYYY-MM-DD），不依赖进程 TZ */
export function shanghaiDate(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * 本周指定星期（今天就是那天则取今天）的 HH:00，按 Asia/Shanghai 解释，返回 ISO。
 * weekday 用 JS 约定：0=周日 … 6=周六，与 site.md 的 delivery.weekly 一致。
 *
 * 刻意不判断「今天这个点是否已过」：动态 cron 正是在设定整点触发，now 必然比整点晚几秒，
 * 若顺延到下周，这封信就永远发不出去。非目标日跑（如周五兜底）自然算出下一个目标日。
 */
export function weekdayAt(weekday: number, hour: number, now = new Date()): string {
  const [year, month, day] = shanghaiDate(now).split('-').map(Number);
  const base = Date.UTC(year!, month! - 1, day!);
  const current = new Date(base).getUTCDay();
  const offset = (weekday - current + 7) % 7;
  const target = new Date(base + offset * 86400000).toISOString().slice(0, 10);
  return new Date(`${target}T${pad(hour)}:00:00+08:00`).toISOString();
}

/** 兼容旧调用方：周六 10:00 的快捷方式。 */
export function saturdayAt(hour: number, now = new Date()): string {
  return weekdayAt(6, hour, now);
}

/**
 * 周报幂等键：以「送达的那个周六」为准，而不是周报生成日。
 * 这样同一周无论周日补跑一次、周五再生成一版，都只会留一封。
 */
export function weeklyDispatchId(deliverAt: string, username: string): string {
  return `${shanghaiDate(new Date(deliverAt))}-${username}-weekly`;
}

/** 某天（上海日历日）的 HH:00，返回 ISO。日报用它算「今天 08:00」 */
export function shanghaiAt(date: string, hour: number): string {
  return new Date(`${date}T${pad(hour)}:00:00+08:00`).toISOString();
}
