---
schema: 1
id: invest-regime
name: 发布市场环境
description: 读取周频牛熊快照与日频位置温度，发布市场环境、温度值与热/正常/冷挡位；周五同日时发布完整周报
room: data-house
params:
  - { key: statePath, label: 快照路径, type: string, default: research/invest-cat/output/public/market_state.json }
  - { key: channel, label: 输出频道, type: channel, default: invest-weekly }
io:
  read: []
  write: ["{{channel}}"]
ai: null
onError: stop
script: main.ts
prompt: null
---
