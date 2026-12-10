---
schema: 1
id: rss-fetch
name: 抓取 RSS
description: 按源抓取标题与链接，按新鲜度过滤；逐源统计进运行记录，标题+链接留痕到 news-raw
room: news-house
params:
  - { key: sourceChannel, label: 源频道, type: channel, default: news-feed }
  - { key: sourceIds, label: 指定源, type: sources, required: false }
  - { key: maxAgeHours, label: 时效小时, type: number, default: 24 }
io: { read: ["{{sourceChannel}}"], write: [news-raw] }
ai: null
onError: continue
script: main.ts
prompt: null
---
