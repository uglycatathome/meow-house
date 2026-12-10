---
schema: 1
id: deliver-outbox
name: 发送待发日报
description: 逐个发送 outbox 中的待发批次，失败重试三次
room: data-house
params: []
io: { read: [], write: [] }
ai: null
onError: stop
script: main.ts
prompt: null
---
