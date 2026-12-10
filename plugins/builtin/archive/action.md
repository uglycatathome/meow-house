---
schema: 1
id: archive
name: 分类归档
description: 按分类写入数据屋频道
room: data-house
params:
  - { key: channelPrefix, label: 频道前缀, type: string, default: news }
io:
  read: []
  write:
    - "{{channelPrefix}}-invest"
    - "{{channelPrefix}}-startup"
    - "{{channelPrefix}}-side"
    - "{{channelPrefix}}-career"
    - "{{channelPrefix}}-topic"
    - "{{channelPrefix}}-life"
ai: null
onError: stop
script: main.ts
prompt: null
---
