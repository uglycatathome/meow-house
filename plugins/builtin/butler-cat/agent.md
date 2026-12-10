---
schema: 3
id: butler-cat
cat:
  name: 缅因
  role: 管家
  breed: 缅因
  palette: { coat: "#8c5a3c", accent: "#d9a441" }
triggers:
  - cron: "0 10 * * 1"
  - manual: true
limits: { timeoutSec: 900, retries: 0, maxConcurrent: 1, misfire: run_once }
ai: { provider: deepseek, model: deepseek-ai/DeepSeek-V4.1-Flash-1017, temperature: 0.3 }
io: { read: [], write: [] }
actions:
  - { id: audit-scan, mode: reference, params: {} }
  - { id: audit-review, mode: reference, params: {} }
  - { id: propose, mode: reference, params: {} }
locale: zh-CN
---
