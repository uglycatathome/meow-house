import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { HousePaths } from '../paths.js';

/**
 * AI 月度用量账本：`data/ai-usage/<yyyy-mm>.json`，一个月一个文件。
 *
 * 为什么单独记账、不去日志里算：日志按天切、30 天清理，跨月对不齐；预算闸需要
 * 「本月到现在花了多少」这个数一直在手边，且不能因为日志被清理就归零。
 *
 * `estimatedCostUsd` 是**估算**：只有 provider 配了单价才算得出来，没配就一直是 0
 * （见 aiService 里的说明）。账本本身只记 token 与算出来的钱，不做汇率换算。
 */
export interface AiUsageMonth {
  month: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  updated_at: string;
}

export interface AiUsageLedgerOptions {
  paths: HousePaths;
  /** 注入 now 便于单测跨月。 */
  now?: () => Date;
}

function zeroMonth(month: string): AiUsageMonth {
  return {
    month,
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    estimatedCostUsd: 0,
    updated_at: new Date(0).toISOString(),
  };
}

export class AiUsageLedger {
  private readonly dataRoot: string;
  private readonly clock: () => Date;
  private state: AiUsageMonth | null = null;

  constructor(opts: AiUsageLedgerOptions) {
    this.dataRoot = opts.paths.data;
    this.clock = opts.now ?? (() => new Date());
  }

  /** `2026-12`。账本按月切，跨月自动换文件（不累加、不迁移）。 */
  month(): string {
    const now = this.clock();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  file(month = this.month()): string {
    return path.join(this.dataRoot, 'ai-usage', `${month}.json`);
  }

  /** 读本月账本（文件不存在 = 本月还没调用过）。可重复调用，只有跨月才清空内存。 */
  async load(): Promise<AiUsageMonth> {
    const month = this.month();
    if (this.state && this.state.month === month) return this.state;
    let raw = '';
    try {
      raw = await readFile(this.file(month), 'utf8');
    } catch {
      this.state = zeroMonth(month);
      return this.state;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<AiUsageMonth>;
      this.state = {
        month,
        calls: Number(parsed.calls ?? 0) || 0,
        promptTokens: Number(parsed.promptTokens ?? 0) || 0,
        completionTokens: Number(parsed.completionTokens ?? 0) || 0,
        estimatedCostUsd: Number(parsed.estimatedCostUsd ?? 0) || 0,
        updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : '',
      };
    } catch {
      // 账本损坏不该让 AI 停摆：从零开始记，下一次写入自动修好它
      this.state = zeroMonth(month);
    }
    return this.state;
  }

  /** 本月已用的估算成本（美元）。未加载时按 0 —— 调用方只会在 load() 之后用它。 */
  spentUsd(): number {
    return this.state?.estimatedCostUsd ?? 0;
  }

  async record(input: {
    promptTokens: number;
    completionTokens: number;
    costUsd: number;
  }): Promise<AiUsageMonth> {
    const current = await this.load();
    const next: AiUsageMonth = {
      month: current.month,
      calls: current.calls + 1,
      promptTokens: current.promptTokens + Math.max(0, input.promptTokens),
      completionTokens: current.completionTokens + Math.max(0, input.completionTokens),
      estimatedCostUsd: current.estimatedCostUsd + Math.max(0, input.costUsd),
      updated_at: this.clock().toISOString(),
    };
    this.state = next;

    const target = this.file(next.month);
    await mkdir(path.dirname(target), { recursive: true });
    // 账本是「钱」，写坏了比丢一条日志严重：临时文件 + rename，避免半截 JSON
    const tmp = path.join(
      path.dirname(target),
      `.${next.month}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
    );
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await rename(tmp, target);
    return next;
  }
}
