---
kind: site
schema: 1
site:
  name: Meow House
  locale: zh-CN
  timezone: Asia/Shanghai
  daily:
    defaultTimeoutSec: 300
    maxConcurrentAgents: 1
  weekly:
    defaultTimeoutSec: 600
  aiMonthlyBudgetUsd: 5
  delivery:
    channels: []
---

# site.md 说明

- `maxConcurrentAgents` 默认 1：插件串行执行，VM 峰值 = 最大那个插件。
- `aiMonthlyBudgetUsd` 是总闸，超过后 AI 网关拒绝调用并记一笔告警。
- `name` 会出现在 3D 小屋与页面标题上；示例用通用名，真实名可自行改。
