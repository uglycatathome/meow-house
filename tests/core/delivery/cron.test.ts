import { describe, expect, it } from 'vitest';
import { DELIVERY_AGENT, deliveryCron } from '../../../packages/core/src/delivery/cron.ts';

describe('邮差调度', () => {
  it('只有两条：用户设的日报时刻 + 周报时刻，没有兜底班次', () => {
    const jobs = deliveryCron({ hour: 8, minute: 0 }, { weekday: 2, hour: 19 });
    expect(jobs).toHaveLength(2);
    expect(jobs.map((job) => job.id)).toEqual(['daily-delivery', 'weekly-delivery']);
    expect(jobs.every((job) => job.agent === DELIVERY_AGENT)).toBe(true);
  });

  it('日报时刻带分钟：设成 07:30 就是 30 7 * * *', () => {
    const [daily] = deliveryCron({ hour: 7, minute: 30 }, { weekday: 6, hour: 10 });
    expect(daily!.cron).toBe('30 7 * * *');
  });

  it('周报时刻按星期 + 整点，分钟固定 0', () => {
    const [, weekly] = deliveryCron({ hour: 8, minute: 0 }, { weekday: 2, hour: 19 });
    expect(weekly!.cron).toBe('0 19 * * 2');
  });
});
