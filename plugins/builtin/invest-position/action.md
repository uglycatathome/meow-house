---
schema: 1
id: invest-position
name: 发布仓位建议
description: 读取周频仓位快照（权益/红利低波/债券三腿），发布到内部原料频道；数字由规则算出，action 不改数
room: data-house
params:
  - { key: positionPath, label: 快照路径, type: string, default: research/invest-cat/output/public/position.json }
  - { key: channel, label: 输出频道, type: channel, default: invest-position }
io:
  read: []
  write: ["{{channel}}"]
ai: null
onError: stop
script: main.ts
prompt: null
---
