---
schema: 1
id: subs-personalize
name: 生成个性化建议
description: 逐订阅者调用一次 AI，精选 1 到 3 条并生成一句话建议
room: data-house
params: []
io: { read: [], write: [] }
ai: { temperature: 0.4 }
onError: stop
script: main.ts
prompt: prompt.md
---
