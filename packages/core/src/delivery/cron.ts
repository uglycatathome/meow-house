/**
 * 邮差的全部调度：只有两个由用户设定的时刻，没有兜底班次。
 *
 * 兜底班次会在用户没订阅的时刻投递，收件人无法解释「为什么这时候收到」，
 * 排查也失去唯一真值。日报时刻来自 `site.md` 的 `delivery.daily`，与周报同源、
 * 同一处修改；`send_at` 只用于界面展示，别在别处再写一份 cron。
 */

/** 送信猫的插件 id（`plugins/builtin/postcat`）。 */
export const DELIVERY_AGENT = 'postcat';

export interface DeliverySchedule {
  id: string;
  agent: string;
  cron: string;
}

export function deliveryCron(
  daily: { hour: number; minute: number },
  weekly: { weekday: number; hour: number },
): DeliverySchedule[] {
  return [
    { id: 'daily-delivery', agent: DELIVERY_AGENT, cron: `${daily.minute} ${daily.hour} * * *` },
    { id: 'weekly-delivery', agent: DELIVERY_AGENT, cron: `0 ${weekly.hour} * * ${weekly.weekday}` },
  ];
}
