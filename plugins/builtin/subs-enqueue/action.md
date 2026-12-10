---
schema: 1
id: subs-enqueue
name: 日报入队
description: 渲染 Markdown 写入 outbox，按日期与用户名幂等
room: data-house
params: []
io: { read: [], write: [] }
ai: null
onError: stop
script: main.ts
prompt: null
---
