---
schema: 1
id: weekly-enqueue
name: 周报入队
description: 把投资猫最新一期周报排进订阅者的信箱，按 site.md 的 delivery.weekly 送达
room: data-house
params:
  - { key: channel, label: 周报频道, type: string, default: invest-weekly }
io:
  read: [invest-weekly]
  write: []
ai: null
onError: continue
script: main.ts
prompt: null
---
