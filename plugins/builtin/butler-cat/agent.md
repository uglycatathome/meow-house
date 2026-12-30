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
# 3D 小屋里的自我介绍。跟着插件走，换一座小屋不用房主再写一遍（apiVersion 2）。
copy:
  room: L
  greeting: "屋里刚转完一圈，都好。有事喊我。"
  intro: "我平时就守在门口。每周一上午十点，我会把屋子挨个看一遍，看看别的猫有没有出岔子。真发现什么，我写下来给你，改不改你定。"
actions:
  - { id: audit-scan, mode: reference, params: {} }
  - { id: audit-review, mode: reference, params: {} }
  - { id: propose, mode: reference, params: {} }
locale: zh-CN
---
