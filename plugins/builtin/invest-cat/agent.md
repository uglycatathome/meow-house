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
  greeting: "今天的数算完了，一会儿贴到客厅电视上。"
  intro: "我看市场的。每个工作日傍晚六点，我把当天的情况写成三句话放到客厅电视上：现在是牛市还是熊市、市场偏冷还是偏热、手里的仓位该留几成。每周的总结交给邮差发出去。我只说眼下什么样，不猜涨跌，也不替你拿主意。"
actions:
  - { id: invest-regime, mode: reference, params: {} }
  - { id: invest-position, mode: reference, params: {} }
locale: zh-CN
---
