import { describe, expect, it } from 'vitest';
import { deliveryTitle, headingDate } from '../../../packages/core/src/delivery/titles.ts';

describe('deliveryTitle', () => {
  it('周报标题用正文里的周线锚点，不用 id 里的送达日', () => {
    expect(
      deliveryTitle({
        id: '2026-11-28-admin-weekly',
        channels: ['invest-weekly'],
        markdown: '# 投资周报 · 2026-11-20\n\n## 市场环境熊市；建议权益仓位 15%',
      }),
    ).toBe('meow-house 投资周报 2026-11-20');
  });

  it('正文标题没有日期时退回 id 日期（别把标题弄空）', () => {
    expect(
      deliveryTitle({ id: '2026-11-28-admin-weekly', channels: ['invest-weekly'], markdown: '# 投资周报\n\n正文' }),
    ).toBe('meow-house 投资周报 2026-11-28');
  });

  it('健康提醒带上是哪一天的日志（id 切不出日期，只能读正文）', () => {
    expect(
      deliveryTitle({
        id: 'health-2026-11-27-admin',
        channels: ['health'],
        markdown: '# meow-house 健康提醒 2026-11-27\n\n需要关注：\n- 投递失败 1 次',
      }),
    ).toBe('meow-house 健康提醒 2026-11-27');
    expect(deliveryTitle({ id: 'health-2026-11-27-admin', channels: ['health'], markdown: '# 健康提醒\n\n无' })).toBe(
      'meow-house 健康提醒',
    );
  });

  it('日报保持 id 日期', () => {
    expect(
      deliveryTitle({
        id: '2026-11-27-admin',
        channels: ['daily-digest'],
        markdown: '# 2026-11-27 定制日报\n\n### 1. 建议',
      }),
    ).toBe('meow-house 日报 2026-11-27');
  });

  it('headingDate 只认第一个一级标题', () => {
    expect(headingDate('# 投资周报 · 2026-11-20\n\n## 本周结论 2026-11-19')).toBe('2026-11-20');
    expect(headingDate('正文没有标题 2026-11-20')).toBeNull();
  });

  it('标题改成「基于 … 周线」这种措辞后，日期仍然取得到', () => {
    expect(headingDate('# 投资周报 · 基于 2026-11-27 周线')).toBe('2026-11-27');
    expect(
      deliveryTitle({
        id: '2026-11-30-admin-weekly',
        channels: ['invest-weekly'],
        markdown: '# 投资周报 · 基于 2026-11-27 周线\n\n## 市场环境熊市；…',
      }),
    ).toBe('meow-house 投资周报 2026-11-27');
  });
});
