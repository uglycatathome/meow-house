import type { ConfigStore } from '../config/configStore.js';
import type { EventLog } from '../logs/logger.js';
import { actorOf, assertAiCall, type Actor, type ActorInput } from '../permissions/capabilities.js';
import { AiUsageLedger } from './usage.js';

/**
 * AI 网关：OpenAI 兼容的 `/chat/completions`，带月度预算闸。
 *
 * 三个刻意的取舍：
 * 1. **只支持 OpenAI 兼容协议**。国内外的服务商基本都提供这一层，换成别家 SDK
 *    只会让插件依赖内核版本，反而更难换。
 * 2. **失败重试 3 次、指数退避**，不去区分 4xx/5xx：配额超限（429）与临时 5xx 在
 *    真实世界里长得很像，重试两次的代价远小于一次漏跑。
 * 3. **预算闸按「估算成本」只在配了单价时生效**。不编一个假的 token 单价出来：
 *    没配单价时账本照样记 token，但 `estimatedCostUsd` 一直是 0，闸门也就不拦
 *    （此时把预算当摆设，比给出假精度诚实）。
 */

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatInput {
  providerId: string;
  model?: string;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
}

export interface ChatResult {
  content: string;
  usage: { prompt: number; completion: number };
  /** 本次调用的估算成本（美元）。没配单价时为 0。 */
  estimatedCostUsd: number;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export interface AiPricing {
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
}

/** 按「每百万 token 单价」折算。价格为 0/缺省时返回 0。 */
export function estimateCostUsd(
  usage: { prompt: number; completion: number },
  pricing: AiPricing,
): number {
  const input = Math.max(0, Number(pricing.inputUsdPerMillion ?? 0));
  const output = Math.max(0, Number(pricing.outputUsdPerMillion ?? 0));
  return (usage.prompt / 1_000_000) * input + (usage.completion / 1_000_000) * output;
}

export class AiBudgetExceededError extends Error {
  readonly code = 'budget-exceeded';
  constructor(
    readonly month: string,
    readonly spentUsd: number,
    readonly limitUsd: number,
  ) {
    super(
      `AI 月度预算已用尽（${month}：已用 $${spentUsd.toFixed(4)} / 上限 $${limitUsd.toFixed(2)}），本次调用被拒绝`,
    );
    this.name = 'AiBudgetExceededError';
  }
}

export interface AiServiceOptions {
  config: ConfigStore;
  usage: AiUsageLedger;
  /** 传了就自动记 ai.call / ai.error / ai.budget，摘要与健康检查才看得见 AI 的状态。 */
  logs?: EventLog;
}

const MAX_ATTEMPTS = 3;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AiService {
  private readonly config: ConfigStore;
  private readonly usage: AiUsageLedger;
  private readonly logs?: EventLog;

  constructor(opts: AiServiceOptions) {
    this.config = opts.config;
    this.usage = opts.usage;
    this.logs = opts.logs;
  }

  /**
   * 月度预算（美元）。`0` = 不限（与订阅里 `maxItems*: 0` 的约定一致）。
   * site.md 没加载时也按不限处理：宁可让调用失败在 provider 那头，也不要因为
   * 配置没就绪就把所有 AI 调用一并拒掉。
   */
  private budgetUsd(): number {
    try {
      return this.config.getSite().runtime.aiMonthlyBudgetUsd;
    } catch {
      return 0;
    }
  }

  /**
   * 调模型。`actor` 传了就要求 `ai:call`：**插件不能自己决定要不要花钱**，
   * 这条闸门和预算闸是两件事（一个是「允不允许」，一个是「还花不花得起」）。
   */
  async chat(input: ChatInput, actor?: ActorInput | Actor): Promise<ChatResult> {
    if (actor) assertAiCall(actorOf(actor));
    const provider = this.config.resolveProvider(input.providerId);
    const model = input.model ?? provider.default_model;

    const ledger = await this.usage.load();
    const limit = this.budgetUsd();
    if (limit > 0 && ledger.estimatedCostUsd >= limit) {
      const error = new AiBudgetExceededError(ledger.month, ledger.estimatedCostUsd, limit);
      this.logs?.record(
        'ai.budget',
        {
          provider: provider.id,
          model,
          month: ledger.month,
          spent_usd: ledger.estimatedCostUsd,
          limit_usd: limit,
        },
        { level: 'warn' },
      );
      throw error;
    }

    const url = `${provider.base_url.replace(/\/+$/, '')}/chat/completions`;
    const body = {
      model,
      messages: input.messages,
      temperature: input.temperature ?? 0.3,
      max_tokens: input.maxTokens,
    };

    let lastError: unknown;
    const startedAt = Date.now();

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${provider.apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout((provider.limits.timeoutSec ?? 60) * 1000),
        });

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${await response.text()}`);
        }

        const data = (await response.json()) as ChatCompletionResponse;
        const content = data.choices?.[0]?.message?.content;
        if (typeof content !== 'string') {
          throw new Error('AI 响应缺少内容');
        }

        const usage = {
          prompt: data.usage?.prompt_tokens ?? 0,
          completion: data.usage?.completion_tokens ?? 0,
        };
        const costUsd = estimateCostUsd(usage, provider.limits);
        await this.usage.record({ promptTokens: usage.prompt, completionTokens: usage.completion, costUsd });
        this.logs?.record('ai.call', {
          provider: provider.id,
          model,
          duration_ms: Date.now() - startedAt,
          tokens: usage,
          cost_usd: Number(costUsd.toFixed(6)),
        });

        return { content, usage, estimatedCostUsd: costUsd };
      } catch (error) {
        lastError = error;
        if (attempt < MAX_ATTEMPTS - 1) {
          await delay(500 * 2 ** attempt);
        }
      }
    }

    const message = lastError instanceof Error ? lastError.message : String(lastError);
    this.logs?.record(
      'ai.error',
      { provider: provider.id, model, error: message, attempts: MAX_ATTEMPTS },
      { level: 'error' },
    );
    throw new Error(`AI 调用失败: ${message}`);
  }
}
