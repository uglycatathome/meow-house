---
schema: 1
kind: site
site:
  name: Meow House
  timezone: Asia/Shanghai
  locale: zh-CN
runtime:
  maxConcurrentAgents: 1
  defaultTimeoutSec: 300
  aiMonthlyBudgetUsd: 5
delivery:
  daily: { hour: 8, minute: 0 }
  weekly: { weekday: 6, hour: 10 }
ops:
  serverMonthlyCostCny: 0
  serverNote: ''
---

# site.md 说明

- `site.name` 出现在 3D 小屋与页面标题上；示例用通用名，真实名可自行改。
- `runtime.maxConcurrentAgents` 默认 1：插件串行执行，VM 峰值 = 最大那个插件；
  给 3 是给「同一时刻起多只猫」留余地，小内存机器别调大。
- `runtime.aiMonthlyBudgetUsd` 是 AI 总闸，超过后 AI 网关拒绝调用并记一笔告警。
- `delivery.daily` / `delivery.weekly` 是**仅有的两个投递时刻**（`site.timezone` 的本地时间）。
  邮差不挂别的固定 cron，改这里后 reload 即生效。
- `ops` 只用于账房展示，没配就是 0，界面显示「未记账」，不会编数字。
