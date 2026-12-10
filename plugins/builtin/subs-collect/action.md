---
schema: 1
id: subs-collect
name: 收集订阅与素材
description: 拉取启用订阅与最近 24h 的六类成品，附已发日报明细供主编判定跨天重复（候选上限以订阅配置为准，未设置才用动作参数）
room: data-house
params:
  - { key: lookbackHours, label: 回看小时, type: number, default: 24 }
  - { key: historyDays, label: 已发送参考天数, type: number, default: 7 }
  - { key: maxItemsPerChannel, label: 每类上限（0=不限）, type: number, default: 0 }
  - { key: maxItemsTotal, label: 候选总上限（0=不限）, type: number, default: 0 }
io:
  read: [news-invest, news-startup, news-side, news-career, news-topic, news-life]
  write: []
ai: null
onError: stop
script: main.ts
prompt: null
---
