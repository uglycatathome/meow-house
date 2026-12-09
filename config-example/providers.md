---
schema: 1
kind: providers
providers:
  - id: example-openai-compatible
    base_url: https://api.example.com/v1
    default_model: example-model
    api_key_enc: REPLACE_WITH_ENCRYPTED_KEY
    enabled: true
    limits:
      rpm: 60
      timeoutSec: 120
---

# providers.md 说明

- `api_key_enc` 是内核用 `MEOW_SECRET` 加密后的密文，**不是明文 key**；
  占位符 `REPLACE_WITH_ENCRYPTED_KEY` 解不开，控制台会显示「未配置」，这是预期行为。
- 限流与超时写在 `limits` 里（`rpm` / `timeoutSec`），AI 网关据此排队与掐表。
  月度总预算不在这里，走 `site.md` 的 `runtime.aiMonthlyBudgetUsd` 一个总闸。
- 明文 key 只存在于 `.env`（不进仓）与内核内存。
- 示例 base_url 一律用 `example.com`，不要写真实供应商内网地址。
