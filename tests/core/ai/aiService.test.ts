import { createServer, type Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { AiBudgetExceededError, AiService, estimateCostUsd } from '../../../packages/core/src/ai/aiService.ts';
import { AiUsageLedger } from '../../../packages/core/src/ai/usage.ts';
import type { ConfigStore } from '../../../packages/core/src/config/configStore.ts';
import { EventLog } from '../../../packages/core/src/logs/logger.ts';
import type { LogEntry, LogStore } from '../../../packages/core/src/logs/store.ts';
import { makeTempRoot } from '../helpers.ts';

interface FakeProvider {
  usage?: { prompt_tokens: number; completion_tokens: number };
  content?: string;
  status?: number;
  body?: string;
}

async function startServer(handler: (req: { url?: string; body: string }) => FakeProvider): Promise<{
  server: Server;
  baseUrl: string;
  calls: () => number;
}> {
  let calls = 0;
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      calls += 1;
      const reply = handler({ url: req.url, body: raw });
      res.statusCode = reply.status ?? 200;
      res.setHeader('content-type', 'application/json');
      res.end(
        reply.status && reply.status >= 400
          ? (reply.body ?? 'boom')
          : JSON.stringify({
              choices: [{ message: { content: reply.content ?? '筛选完成' } }],
              usage: reply.usage ?? { prompt_tokens: 12, completion_tokens: 5 },
            }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, calls: () => calls };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function setup(opts: {
  baseUrl: string;
  budgetUsd?: number;
  pricing?: { inputUsdPerMillion?: number; outputUsdPerMillion?: number };
}) {
  const paths = await makeTempRoot('meow-test-ai-');
  const entries: LogEntry[] = [];
  const logStore = {
    append: async (entry: LogEntry) => {
      entries.push(entry);
    },
  } as unknown as LogStore;
  const logs = new EventLog(logStore);
  const config = {
    resolveProvider: () => ({
      id: 'fake',
      base_url: opts.baseUrl,
      api_key_enc: '',
      apiKey: 'sk-test',
      default_model: 'fake-model',
      enabled: true,
      limits: {
        rpm: 60,
        timeoutSec: 5,
        inputUsdPerMillion: opts.pricing?.inputUsdPerMillion ?? 0,
        outputUsdPerMillion: opts.pricing?.outputUsdPerMillion ?? 0,
      },
    }),
    getSite: () => ({ runtime: { aiMonthlyBudgetUsd: opts.budgetUsd ?? 0 } }),
  } as unknown as ConfigStore;
  const usage = new AiUsageLedger({ paths });
  const service = new AiService({ config, usage, logs });
  return { service, usage, entries, logs };
}

const hiAgain = { providerId: 'fake', messages: [{ role: 'user' as const, content: 'hi' }] };

describe('AiService', () => {
  it('调用 OpenAI 兼容接口并返回内容与用量，同时记账', async () => {
    const fake = await startServer(() => ({ content: '筛选完成', usage: { prompt_tokens: 12, completion_tokens: 5 } }));
    const { service, usage, entries } = await setup({ baseUrl: fake.baseUrl });

    const result = await service.chat(hiAgain);
    expect(result.content).toBe('筛选完成');
    expect(result.usage).toEqual({ prompt: 12, completion: 5 });
    expect(result.estimatedCostUsd).toBe(0);

    const ledger = await usage.load();
    expect(ledger.calls).toBe(1);
    expect(ledger.promptTokens).toBe(12);
    expect(ledger.completionTokens).toBe(5);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(entries.map((entry) => entry.type)).toContain('ai.call');
    await closeServer(fake.server);
  });

  it('5xx 会重试后失败，并记 ai.error', async () => {
    const fake = await startServer(() => ({ status: 500, body: 'boom' }));
    const { service, entries } = await setup({ baseUrl: fake.baseUrl });

    await expect(service.chat(hiAgain)).rejects.toThrow('AI 调用失败');
    expect(fake.calls()).toBe(3);

    await new Promise((resolve) => setTimeout(resolve, 0));
    const errorEntry = entries.find((entry) => entry.type === 'ai.error');
    expect(errorEntry).toMatchObject({ level: 'error', data: { attempts: 3 } });
    await closeServer(fake.server);
  }, 20000);

  it('配了单价就按 token 折算成本', async () => {
    const fake = await startServer(() => ({ usage: { prompt_tokens: 2_000_000, completion_tokens: 1_000_000 } }));
    const { service, usage } = await setup({
      baseUrl: fake.baseUrl,
      pricing: { inputUsdPerMillion: 0.5, outputUsdPerMillion: 2 },
    });

    const result = await service.chat(hiAgain);
    // 2M * 0.5/M + 1M * 2/M = 1 + 2
    expect(result.estimatedCostUsd).toBeCloseTo(3, 6);
    expect((await usage.load()).estimatedCostUsd).toBeCloseTo(3, 6);
    await closeServer(fake.server);
  });

  it('预算用尽后拒绝调用，且不再打 provider', async () => {
    const fake = await startServer(() => ({ usage: { prompt_tokens: 2, completion_tokens: 0 } }));
    const { service, entries } = await setup({
      baseUrl: fake.baseUrl,
      budgetUsd: 1,
      // 1 美元 / token：2 个 token 就把 1 美元预算打满
      pricing: { inputUsdPerMillion: 1_000_000 },
    });

    await service.chat(hiAgain);
    const callsAfterFirst = fake.calls();

    await expect(service.chat(hiAgain)).rejects.toBeInstanceOf(AiBudgetExceededError);
    await expect(service.chat(hiAgain)).rejects.toThrow(/预算已用尽/);
    expect(fake.calls()).toBe(callsAfterFirst);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(entries.filter((entry) => entry.type === 'ai.budget')).toHaveLength(2);
    await closeServer(fake.server);
  });

  it('预算 0 视为不限', async () => {
    const fake = await startServer(() => ({ usage: { prompt_tokens: 5_000_000, completion_tokens: 5_000_000 } }));
    const { service } = await setup({
      baseUrl: fake.baseUrl,
      budgetUsd: 0,
      pricing: { inputUsdPerMillion: 100, outputUsdPerMillion: 100 },
    });
    await service.chat(hiAgain);
    await service.chat(hiAgain);
    expect(fake.calls()).toBe(2);
    await closeServer(fake.server);
  });
});

describe('estimateCostUsd', () => {
  it('按百万 token 单价折算，缺省价格算 0', () => {
    expect(estimateCostUsd({ prompt: 1_000_000, completion: 0 }, { inputUsdPerMillion: 2 })).toBe(2);
    expect(estimateCostUsd({ prompt: 0, completion: 1_000_000 }, { outputUsdPerMillion: 3 })).toBe(3);
    expect(estimateCostUsd({ prompt: 500_000, completion: 500_000 }, {})).toBe(0);
  });
});
