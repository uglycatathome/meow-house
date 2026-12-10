---
schema: 3
id: invest-cat
cat:
  name: 布偶
  role: 投资分析师
  breed: 布偶
  palette: { coat: "#d8cfc4", accent: "#7aa6c2" }
triggers:
  - cron: "0 18 * * 1-5"
  - manual: true
limits: { timeoutSec: 300, retries: 1, maxConcurrent: 1, misfire: run_once }
ai: { provider: deepseek, model: deepseek-ai/DeepSeek-V4.1-Flash-1017, temperature: 0.2 }
io:
  write: [invest-weekly, invest-position]
actions:
  - { id: invest-regime, mode: reference, params: {} }
  - { id: invest-position, mode: reference, params: {} }
locale: zh-CN
---
