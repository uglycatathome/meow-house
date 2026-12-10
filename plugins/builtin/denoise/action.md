---
schema: 1
id: denoise
name: 去噪
description: 删除广告、模板化与低信息量条目
room: news-house
# 没有 maxItems：原本声明的「最大条数 60」代码从不读取，是死参数（2026-11-26 删）。
# 硬上限会随机丢条目，加源后（界面/36kr 快讯）更容易把部委政策挤掉；
# 留多少条由提示词判断，不按条数截断。
params: []
io: { read: [], write: [] }
ai: { temperature: 0.2 }
onError: stop
script: main.ts
prompt: prompt.md
---
