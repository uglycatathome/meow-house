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
  greeting: "钥匙在我这儿。屋里都看过了，就等你一句话。"
  intro: "我是管家。每周一 10:00 把屋子巡一遍：另外五只猫的配置、动作库、最近的日志逐项对；发现该修的就写成一份方案递给你，不擅自改配置。平时屋子安静，就是我在门口守着。"
actions:
  - { id: audit-scan, mode: reference, params: {} }
  - { id: audit-review, mode: reference, params: {} }
  - { id: propose, mode: reference, params: {} }
locale: zh-CN
---
