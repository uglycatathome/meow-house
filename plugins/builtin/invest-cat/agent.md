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
# 3D 小屋里的自我介绍。跟着插件走，换一座小屋不用房主再写一遍（apiVersion 2）。
copy:
  room: S
  greeting: "数字刚算完，温度还在正常挡。"
  intro: "我是投资分析师。工作日 18:00 更新三行：牛熊结论、位置温度（0 近底、100 近顶）、建议仓位；周报正文每个交易日重算，到周报时刻交给邮差。温度只说现在站在区间哪一头，不预测涨跌，也不构成投资建议。"
actions:
  - { id: invest-regime, mode: reference, params: {} }
  - { id: invest-position, mode: reference, params: {} }
locale: zh-CN
---
