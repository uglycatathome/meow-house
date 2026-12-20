import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LogStore, localDate, type LogEntry } from '../../../packages/core/src/logs/store.ts';
import { makeTempRoot } from '../helpers.ts';

function entry(
  ts: string,
  type: string,
  data: Record<string, unknown> = {},
  level: LogEntry['level'] = 'info',
  agent?: string,
): LogEntry {
  return { ts, type, level, data, ...(agent ? { agent } : {}) };
}

async function setup() {
  const paths = await makeTempRoot('meow-test-logs-');
  const store = new LogStore({ paths, now: () => new Date('2026-11-16T12:00:00+08:00') });
  return { paths, store, dir: path.join(paths.data, 'logs') };
}

describe('LogStore', () => {
  it('按日期切分文件并支持类型/猫/等级/时间过滤', async () => {
    const { store, dir } = await setup();
    await store.append(entry('2026-11-15T10:00:00+08:00', 'run.finished', { status: 'failed' }, 'error', 'tabby'));
    await store.append(entry('2026-11-15T11:00:00+08:00', 'run.finished', { status: 'success' }, 'info', 'siamese'));
    await store.append(entry('2026-11-16T09:00:00+08:00', 'change.proposed', { scope: 'shared' }, 'info', 'maine-coon'));

    expect(localDate(new Date('2026-11-15T23:30:00'))).toBe('2026-11-15');
    expect(await readFile(path.join(dir, '2026-11-15.jsonl'), 'utf8')).toContain('run.finished');

    const all = await store.query({ since: '2026-11-15', until: '2026-11-16' });
    expect(all).toHaveLength(3);
    expect(all[0]?.ts).toBe('2026-11-15T10:00:00+08:00');

    expect(await store.query({ type: 'change.proposed', since: '2026-11-16' })).toHaveLength(1);
    expect(await store.query({ agent: 'siamese', since: '2026-11-15' })).toHaveLength(1);
    expect(await store.query({ level: 'error', since: '2026-11-15' })).toHaveLength(1);
    expect(await store.query({ since: '2026-11-16' })).toHaveLength(1);
    expect(await store.dates()).toEqual(['2026-11-15', '2026-11-16']);
  });

  it('limit 取最近 N 条并按时间升序返回', async () => {
    const { store } = await setup();
    for (let hour = 1; hour <= 5; hour += 1) {
      await store.append(entry(`2026-11-16T0${hour}:00:00+08:00`, 'run.started', {}, 'info', 'tabby'));
    }
    const logs = await store.query({ since: '2026-11-16', limit: 2 });
    expect(logs.map((item) => item.ts)).toEqual([
      '2026-11-16T04:00:00+08:00',
      '2026-11-16T05:00:00+08:00',
    ]);
  });

  it('跳过坏行，坏数据不影响其余事件', async () => {
    const { store, dir } = await setup();
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, '2026-11-15.jsonl'),
      `${JSON.stringify(entry('2026-11-15T08:00:00+08:00', 'run.started'))}\nnot-json\n\n`,
      'utf8',
    );
    expect(await store.query({ since: '2026-11-15', until: '2026-11-15' })).toHaveLength(1);
  });

  it('摘要包含运行统计、异常、越权与需要关注', async () => {
    const { store } = await setup();
    for (let i = 0; i < 3; i += 1) {
      await store.append(
        entry(
          `2026-11-15T1${i}:00:00+08:00`,
          'run.finished',
          { status: 'failed', duration_ms: 100, error: 'boom' },
          'error',
          'tabby',
        ),
      );
    }
    await store.append(
      entry(
        '2026-11-15T13:00:00+08:00',
        'internal.denied',
        { status: 403, error: 'no-authorized-target', url: '/api/internal/agents/x/fix' },
        'warn',
        'birman',
      ),
    );
    await store.append(entry('2026-11-15T14:00:00+08:00', 'system.reload', { kind: 'agents', ok: false }, 'warn'));
    await store.append(entry('2026-11-15T15:00:00+08:00', 'delivery.finished', { status: 'failed' }, 'error'));

    const text = await store.summary('2026-11-15');
    expect(text).toContain('# meow-house 运行日志 2026-11-15');
    expect(text).toContain('tabby');
    expect(text).toContain('internal.denied');
    expect(text).toContain('需要关注');
    expect(text).toContain('tabby 当日失败 3 次');
    expect(text).toContain('越权拒绝调用 1 次');
    expect(text).toContain('投递失败 1 次');
  });

  it('重载失败后又成功：只进摘要，不叫醒', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T17:16:43+08:00', 'system.reload', { kind: 'config', ok: false, errors: ['bad indentation'] }, 'error'),
    );
    await store.append(entry('2026-11-15T17:16:54+08:00', 'system.reload', { kind: 'config', ok: true, errors: [] }));
    const text = await store.summary('2026-11-15');
    expect(text).not.toContain('重载失败且未恢复');
    expect(text).toContain('重载失败 1 次（随后已恢复）');
  });

  it('跨零点重启：昨天的失败按「次日已恢复」处理，不叫醒', async () => {
    const { store } = await setup();
    // 用本地时间构造，别让 CI 与非 CI 的时区差异把 00:05 算到前一天
    const local = (day: number, hour: number, minute: number) =>
      new Date(2026, 10, day, hour, minute).toISOString();
    await store.append(
      entry(local(15, 23, 55), 'system.reload', { kind: 'config', ok: false, errors: ['maxItems must be > 0'] }, 'error'),
    );
    await store.append(entry(local(16, 0, 5), 'system.reload', { kind: 'boot', ok: true, errors: [] }));
    await store.append(entry(local(16, 0, 5), 'system.startup', { agents: 6, actions: 18 }));

    // 出报告时必须重算（fresh），而且要回看下一天才看得见这次重启
    const text = await store.summary('2026-11-15', { fresh: true });
    expect(text).not.toContain('重载失败且未恢复');
    expect(text).toContain('重载失败 1 次（随后已恢复）');
  });

  it('重载失败且没恢复：仍然叫醒', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T17:16:43+08:00', 'system.reload', { kind: 'config', ok: false, errors: ['bad indentation'] }, 'error'),
    );
    expect(await store.summary('2026-11-15')).toContain('重载失败且未恢复');
  });

  it('重载失败后重启：算已恢复，只进摘要', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T22:53:07+08:00', 'system.reload', { kind: 'config', ok: false, errors: ['maxItems must be > 0'] }, 'error'),
    );
    await store.append(entry('2026-11-15T22:58:15+08:00', 'system.reload', { kind: 'boot', ok: true, errors: [] }));
    await store.append(entry('2026-11-15T22:58:15+08:00', 'system.startup', { agents: 6, actions: 18 }));
    const text = await store.summary('2026-11-15');
    expect(text).not.toContain('重载失败且未恢复');
    expect(text).toContain('重载失败 1 次（随后已恢复）');
    // boot 不算一次人为重载，计数只算那一次失败的
    expect(text).toContain('重载 1 次（失败 1）');
    // 也不在时间线里重复播报（system.startup 已经说明过这次启动）
    expect(text).not.toContain('boot ok');
  });

  it('失败的详情只出现一次：异常与失败、系统事件不重复', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T22:53:07+08:00', 'system.reload', { kind: 'config', ok: false, errors: ['maxItems must be > 0'] }, 'error'),
    );
    const text = await store.summary('2026-11-15');
    expect(text.split('maxItems must be > 0').length - 1).toBe(1);
    expect(text).toContain('## 异常与失败');
  });

  it('重试不算新失败：3 次失败里 2 次是重试，只进摘要不叫醒', async () => {
    const { store } = await setup();
    for (const hour of ['09', '10', '17']) {
      await store.append(
        entry(`2026-11-15T${hour}:00:00+08:00`, 'run.finished', { status: 'failed', duration_ms: 100 }, 'error', 'tabby'),
      );
    }
    for (const hour of ['10', '17']) {
      await store.append(entry(`2026-11-15T${hour}:00:01+08:00`, 'trigger.retry', { trigger: 'cron', attempt: 1 }, 'warn', 'tabby'));
    }

    const text = await store.summary('2026-11-15');
    const attention = text.slice(text.indexOf('## 需要关注'));
    // 3 条失败 − 2 次重试 = 1 个班次没补齐，不到门槛
    expect(attention).toContain('- 无');
    expect(attention).not.toContain('tabby 当日失败');
    expect(attention).toContain('记录 3 次失败，其中 2 次是重试，实际只有 1 次没补齐');
    expect(text).toContain('失败或超时 3，其中 2 次是重试');
  });

  it('扣掉重试后仍有 3 个班次没补齐，照旧提醒', async () => {
    const { store } = await setup();
    for (let i = 0; i < 5; i += 1) {
      await store.append(
        entry(`2026-11-15T1${i}:00:00+08:00`, 'run.finished', { status: 'failed', duration_ms: 100 }, 'error', 'tabby'),
      );
    }
    for (let i = 0; i < 2; i += 1) {
      await store.append(entry(`2026-11-15T1${i}:00:01+08:00`, 'trigger.retry', { trigger: 'cron', attempt: 1 }, 'warn', 'tabby'));
    }

    const attention = (await store.summary('2026-11-15')).split('## 需要关注')[1] ?? '';
    expect(attention).toContain('- tabby 当日失败 3 次（已扣 2 次重试）');
  });

  it('单条 error 与单次兜底补跑不进「需要关注」，只在摘要里留一句', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T10:00:00+08:00', 'run.finished', { status: 'failed', duration_ms: 10, error: 'boom' }, 'error', 'tabby'),
    );
    await store.append(entry('2026-11-15T11:00:00+08:00', 'delivery.nudge', { reason: 'startup', pending: 1 }, 'warn', 'siamese'));

    const text = await store.summary('2026-11-15');
    const attention = text.slice(text.indexOf('## 需要关注'));
    // 这一节是健康提醒唯一依据：一条 error 不该把微信叫醒
    expect(attention).toContain('- 无');
    expect(attention).not.toContain('- 存在 1 条 error 级事件');
    expect(attention).not.toContain('- 投递兜底补跑');
    // run.finished 的失败已由「按猫失败计数」认领，不再重复算兜底 error
    expect(attention).not.toContain('error 级事件');
    expect(attention).toContain('兜底补跑 1 次');
    expect(attention).toContain('未达提醒门槛');
  });

  it('部署窗口的已恢复故障不叫醒：重载失败/失败运行/重启前越权都不重复计入', async () => {
    const { store } = await setup();
    await store.append(entry('2026-12-19T18:41:25+08:00', 'system.reload', { kind: 'boot', ok: true, errors: [] }));
    await store.append(
      entry('2026-12-19T18:41:25+08:00', 'system.reload', {
        kind: 'dynamic-cron',
        ok: false,
        errors: ['daily-delivery: agent siamese 不存在'],
      }, 'error'),
    );
    await store.append(
      entry('2026-12-19T18:41:25+08:00', 'system.reload', {
        kind: 'dynamic-cron',
        ok: false,
        errors: ['weekly-delivery: agent siamese 不存在'],
      }, 'error'),
    );
    await store.append(
      entry('2026-12-19T18:45:41+08:00', 'internal.denied', { status: 403, url: '/api/internal/outbox' }, 'warn', 'postcat'),
    );
    await store.append(
      entry('2026-12-19T18:45:41+08:00', 'run.finished', { status: 'failed', duration_ms: 10, error: '403' }, 'error', 'postcat'),
    );
    await store.append(entry('2026-12-19T18:45:41+08:00', 'trigger.retry', { trigger: 'catchup', attempt: 1 }, 'warn', 'postcat'));
    await store.append(
      entry('2026-12-19T18:45:49+08:00', 'internal.denied', { status: 403, url: '/api/internal/outbox' }, 'warn', 'postcat'),
    );
    await store.append(
      entry('2026-12-19T18:45:49+08:00', 'run.finished', { status: 'failed', duration_ms: 10, error: '403' }, 'error', 'postcat'),
    );
    // 修复后重建，健康启动 + 邮差运行成功
    await store.append(entry('2026-12-19T18:50:25+08:00', 'system.reload', { kind: 'boot', ok: true, errors: [] }));
    await store.append(
      entry('2026-12-19T18:50:39+08:00', 'run.finished', { status: 'success', duration_ms: 10 }, 'info', 'postcat'),
    );

    const text = await store.summary('2026-12-19');
    const attention = text.slice(text.indexOf('## 需要关注'));
    expect(attention).toContain('- 无');
    expect(attention).not.toContain('error 级事件');
    expect(attention).not.toContain('- 存在越权拒绝调用');
    expect(attention).toContain('重载失败 2 次（随后已恢复）');
    expect(attention).toContain('2 次越权拒绝调用（随后已健康重启');
  });

  it('最近一次健康启动之后的越权拒绝仍然叫醒', async () => {
    const { store } = await setup();
    await store.append(entry('2026-12-19T08:00:00+08:00', 'system.reload', { kind: 'boot', ok: true, errors: [] }));
    await store.append(
      entry('2026-12-19T10:00:00+08:00', 'internal.denied', { status: 403, url: '/api/internal/outbox' }, 'warn', 'postcat'),
    );

    const text = await store.summary('2026-12-19');
    const attention = text.slice(text.indexOf('## 需要关注'));
    expect(attention).toContain('- 存在越权拒绝调用 1 次');
  });

  it('投递重试成功不算失败，只在摘要里留一句重试', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T08:00:01+08:00', 'delivery.retry', { status: 'failed', error: 'fetch failed', attempt: 1, max_attempts: 3 }, 'warn'),
    );
    await store.append(entry('2026-11-15T08:00:14+08:00', 'delivery.finished', { status: 'sent' }, 'info'));

    const text = await store.summary('2026-11-15');
    const attention = text.slice(text.indexOf('## 需要关注'));
    expect(attention).toContain('- 无');
    expect(attention).not.toContain('投递失败');
    expect(text).toContain('投递 1 成功 / 0 失败（另有 1 次重试成功）');
    expect(text).toContain('delivery.retry：fetch failed（第 1/3 次，稍后重试）');
  });

  it('事件行不留悬空的「：」，健康提醒的记账不算异常', async () => {
    const { store } = await setup();
    await store.append(
      entry(
        '2026-11-15T08:11:42+08:00',
        'health.report',
        { date: '2026-11-14', issues: ['投递失败 1 次'], recipients: ['admin'] },
        'warn',
      ),
    );
    await store.append(
      entry(
        '2026-11-15T08:41:42+08:00',
        'delivery.nudge',
        { reason: 'interval', pending: 1, oldest: 'health-2026-11-14-admin', overdue_ms: 1799939 },
        'warn',
        'siamese',
      ),
    );

    const text = await store.summary('2026-11-15');
    const problems = text.slice(text.indexOf('## 异常与失败'), text.indexOf('## 猫际协作与越权'));
    expect(problems).not.toContain('health.report');
    expect(problems).toContain('08:41:42 siamese delivery.nudge：兜底补跑：积压 1 封，最久超时 30 分钟（interval）');
    expect(text).toContain('08:11:42 health.report：已生成（1 项 → admin）');
    expect(text).not.toMatch(/：\s*$/m);
  });

  it('够两条 error / 两次补跑才进「需要关注」', async () => {
    const { store } = await setup();
    for (const hour of ['10', '11']) {
      await store.append(
        entry(`2026-11-15T${hour}:00:00+08:00`, 'run.started', { status: 'failed' }, 'error', 'british-shorthair'),
      );
    }
    await store.append(entry('2026-11-15T12:00:00+08:00', 'delivery.nudge', { reason: 'startup', pending: 2 }, 'warn', 'siamese'));
    await store.append(entry('2026-11-15T13:00:00+08:00', 'delivery.nudge', { reason: 'interval', pending: 1 }, 'warn', 'siamese'));

    const text = await store.summary('2026-11-15');
    const attention = text.slice(text.indexOf('## 需要关注'));
    expect(attention).toContain('- 存在 2 条 error 级事件');
    expect(attention).toContain('- 投递兜底补跑 2 次');
    expect(attention).not.toContain('另有');
  });

  it('健康提醒 / 补发日报的兜底补跑不算漏班，不再叫醒', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-28T08:33:07+08:00', 'delivery.nudge', { reason: 'interval', pending: 1, oldest: 'health-2026-11-27-admin', overdue_ms: 1200002 }, 'warn', 'siamese'),
    );
    await store.append(
      entry('2026-11-28T17:57:10+08:00', 'delivery.nudge', { reason: 'interval', pending: 1, oldest: '2026-11-28-admin-r2', overdue_ms: 1609728 }, 'warn', 'siamese'),
    );

    const text = await store.summary('2026-11-28');
    const attention = text.slice(text.indexOf('## 需要关注'));
    expect(attention).toContain('- 无');
    expect(attention).not.toContain('整点班次漏跑');
    expect(attention).toContain('健康提醒在班次间隙生成，兜底补发 1 次');
    expect(attention).toContain('补发日报提前送达 1 次');
  });

  it('真漏班仍按 ≥2 次提醒，健康提醒 / 补发版不掺进漏班计数', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T08:20:00+08:00', 'delivery.nudge', { reason: 'interval', pending: 1, oldest: '2026-11-15-admin', overdue_ms: 1200000 }, 'warn', 'siamese'),
    );
    await store.append(
      entry('2026-11-15T09:20:00+08:00', 'delivery.nudge', { reason: 'interval', pending: 1, oldest: '2026-11-15-admin-weekly', overdue_ms: 1200000 }, 'warn', 'siamese'),
    );
    await store.append(
      entry('2026-11-15T10:20:00+08:00', 'delivery.nudge', { reason: 'interval', pending: 1, oldest: 'health-2026-11-14-admin', overdue_ms: 1200000 }, 'warn', 'siamese'),
    );
    await store.append(
      entry('2026-11-15T17:57:00+08:00', 'delivery.nudge', { reason: 'interval', pending: 1, oldest: '2026-11-15-admin-r2', overdue_ms: 1200000 }, 'warn', 'siamese'),
    );

    const attention = (await store.summary('2026-11-15')).split('## 需要关注')[1] ?? '';
    expect(attention).toContain('- 投递兜底补跑 2 次（整点班次漏跑）');
    expect(attention).not.toContain('补跑 4 次');
  });

  it('watchdog 自己叫不动邮差是真故障，不受漏班门槛限制', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T08:20:00+08:00', 'delivery.nudge', { reason: 'interval', error: 'enqueue failed' }, 'error', 'siamese'),
    );

    const attention = (await store.summary('2026-11-15')).split('## 需要关注')[1] ?? '';
    expect(attention).toContain('- 投递兜底补跑失败 1 次');
  });

  it('事件时间按北京时间显示（ts 是 UTC）', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T01:37:48.000Z', 'run.finished', { status: 'failed', duration_ms: 10, error: 'fetch failed' }, 'error', 'tabby'),
    );
    const text = await store.summary('2026-11-15');
    // UTC 01:37:48 = 北京时间 09:37:48
    expect(text).toContain('09:37:48');
    expect(text).not.toContain('01:37:48');
  });

  it('失效 token 不算越权：单次只进摘要，够 5 次才提醒', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T14:43:36+08:00', 'internal.stale-token', { status: 401, error: 'invalid run token', url: '/api/internal/sources' }),
    );
    const once = await store.summary('2026-11-15');
    expect(once.slice(once.indexOf('## 需要关注'))).toContain('- 无');
    expect(once.slice(once.indexOf('## 需要关注'))).toContain('失效 token 调用');

    for (let i = 0; i < 4; i += 1) {
      await store.append(
        entry(`2026-11-15T15:0${i}:00+08:00`, 'internal.stale-token', { status: 401, error: 'invalid run token', url: '/api/internal/sources' }),
      );
    }
    const many = await store.summary('2026-11-15');
    expect(many.slice(many.indexOf('## 需要关注'))).toContain('5 次失效 token 调用（疑似探测）');
  });

  it('AI 预算拒绝会进摘要系统事件，且不重复计入 error', async () => {
    const { store } = await setup();
    await store.append(
      entry('2026-11-15T10:00:00+08:00', 'ai.budget', { spent_usd: 5.01, limit_usd: 5 }, 'warn', 'tabby'),
    );
    const text = await store.summary('2026-11-15');
    expect(text).toContain('本月已用 $5.0100 / 上限 $5.00，拒绝调用');
  });

  it('cleanup 只删除超过保留期的文件', async () => {
    const { store, dir } = await setup();
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, '2026-09-01.jsonl'), '{}\n', 'utf8');
    await writeFile(path.join(dir, '2026-09-01.md'), 'old', 'utf8');
    await writeFile(path.join(dir, '2026-11-15.jsonl'), '{}\n', 'utf8');

    expect(await store.cleanup()).toBe(2);
    expect(await readFile(path.join(dir, '2026-11-15.jsonl'), 'utf8')).toContain('{}');
  });

  it('摘要缓存：不 fresh 时命中已有 md，fresh 时重算', async () => {
    const { store, dir } = await setup();
    await store.append(entry('2026-11-15T10:00:00+08:00', 'run.finished', { status: 'success', duration_ms: 5 }, 'info', 'tabby'));
    const first = await store.summary('2026-11-15');
    expect(first).toContain('tabby');

    // 手工改 md，模拟「零点翻页时写死的旧结论」；mtime 必须严格新于 jsonl 才算缓存命中
    const target = path.join(dir, '2026-11-15.md');
    await writeFile(target, '# 旧摘要\n', 'utf8');
    const later = new Date(Date.now() + 5000);
    await utimes(target, later, later);
    expect(await store.summary('2026-11-15')).toBe('# 旧摘要\n');
    expect(await store.summary('2026-11-15', { fresh: true })).toContain('meow-house 运行日志');
  });
});
