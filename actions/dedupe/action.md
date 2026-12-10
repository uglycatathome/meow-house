---
schema: 1
id: dedupe
name: 去重
description: 初检合并同源副本，重复判定交由 AI 按序号裁决
room: news-house
params:
  - { key: semantic, label: AI 语义去重, type: boolean, default: true }
io: { read: [], write: [] }
ai: { temperature: 0.1 }
onError: stop
script: main.ts
prompt: prompt.md
---
