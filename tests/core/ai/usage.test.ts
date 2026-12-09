import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AiUsageLedger } from '../../../packages/core/src/ai/usage.ts';
import { makeTempRoot } from '../helpers.ts';

describe('AiUsageLedger', () => {
  it('文件不存在时本月从零开始，且不会因为读取失败抛错', async () => {
    const paths = await makeTempRoot('meow-test-usage-');
    const ledger = new AiUsageLedger({ paths });
    const state = await ledger.load();
    expect(state).toMatchObject({ month: '2026-12', calls: 0, promptTokens: 0, estimatedCostUsd: 0 });
    expect(ledger.spentUsd()).toBe(0);
  });

  it('累计调用次数、token 与成本，并落盘可重读', async () => {
    const paths = await makeTempRoot('meow-test-usage-');
    const ledger = new AiUsageLedger({ paths });
    await ledger.record({ promptTokens: 100, completionTokens: 20, costUsd: 0.001 });
    await ledger.record({ promptTokens: 50, completionTokens: 10, costUsd: 0.0005 });

    expect(ledger.spentUsd()).toBeCloseTo(0.0015, 8);
    const raw = await readFile(ledger.file(), 'utf8');
    expect(JSON.parse(raw)).toMatchObject({
      calls: 2,
      promptTokens: 150,
      completionTokens: 30,
    });

    const reloaded = new AiUsageLedger({ paths });
    expect((await reloaded.load()).calls).toBe(2);
  });

  it('跨月自动换文件，不把上个月的钱算进来', async () => {
    const paths = await makeTempRoot('meow-test-usage-');
    let month = 11;
    const ledger = new AiUsageLedger({ paths, now: () => new Date(2026, month - 1, 15, 10, 0, 0) });
    await ledger.record({ promptTokens: 1000, completionTokens: 0, costUsd: 1.5 });
    expect(ledger.month()).toBe('2026-11');

    month = 12;
    expect(ledger.month()).toBe('2026-12');
    expect((await ledger.load()).month).toBe('2026-12');
    expect(ledger.spentUsd()).toBe(0);

    await ledger.record({ promptTokens: 10, completionTokens: 0, costUsd: 0.1 });
    expect(ledger.spentUsd()).toBeCloseTo(0.1, 8);
    // 上个月的账还在
    const november = JSON.parse(await readFile(path.join(paths.data, 'ai-usage', '2026-11.json'), 'utf8'));
    expect(november.calls).toBe(1);
  });

  it('账本损坏时从零开始记，下一次写入自动修好', async () => {
    const paths = await makeTempRoot('meow-test-usage-');
    const ledger = new AiUsageLedger({ paths });
    await mkdir(path.join(paths.data, 'ai-usage'), { recursive: true });
    await writeFile(ledger.file(), '{ 不是 json', 'utf8');

    expect((await ledger.load()).calls).toBe(0);
    await ledger.record({ promptTokens: 1, completionTokens: 1, costUsd: 0 });
    expect(JSON.parse(await readFile(ledger.file(), 'utf8')).calls).toBe(1);
  });
});
