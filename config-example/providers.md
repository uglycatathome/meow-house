---
kind: providers
schema: 1
providers:
  - id: example-openai-compatible
    enabled: true
    base_url: https://api.example.com/v1
    default_model: example-model
    api_key_enc: REPLACE_WITH_ENCRYPTED_KEY
    timeoutSec: 60
    rpm: 60
    limits:
      monthlyBudgetUsd: 5
---

# providers.md 说明

- `api_key_enc` 是内核用 `MEOW_SECRET` 加密后的密文，**不是明文 key**。
- 明文 key 只存在于 `.env`（不进仓）与内核内存。
- 示例 base_url 一律用 `example.com`，不要写真实供应商内网地址。
