---
schema: 3
id: news-editor
cat:
  name: 狸花
  role: 记者
  breed: 狸花
  palette: { coat: "#8a6a4f", accent: "#f2c14e" }
triggers:
  # 04:00 抓取 + 分类，04:30 主编猫接手出日报；09:30、17:00 是兜底班次。
  # limits.misfire: run_once 会在整班漏跑时自动补一次；抓取按 maxAge 增量、重跑幂等
  - cron: "0 4 * * *"
  - cron: "30 9 * * *"
  - cron: "0 17 * * *"
  - manual: true
# timeoutSec 900→1200（11-26 接入界面/36kr 后池子从约 120 条涨到 400 条），
# 1200→1800（同日 17:00 班在 classify 上连续撞 AI 超时：364 条输入单次调用超过 provider
# 原来 120s 的上限，三次重试全废、整班失败）。provider 超时已提到 240s，
# 单阶段最坏 3×240=720s，给四段留出余量。门槛不放宽，只给时间。
limits: { timeoutSec: 1800, retries: 1, maxConcurrent: 1, misfire: run_once }
ai: { provider: deepseek, model: deepseek-ai/DeepSeek-V4.1-Flash-1017, temperature: 0.3 }
io:
  read: [news-feed]
  write: [news-invest, news-startup, news-side, news-career, news-topic, news-life]
# 3D 小屋里的自我介绍。跟着插件走，换一座小屋不用房主再写一遍（apiVersion 2）。
copy:
  room: D
  greeting: "刚回来，爪子还带着墨。有事快说，我四点还得再出门一趟。"
  intro: "我是记者。每天 04:00 出门把四十多个新闻源翻一遍，按投资、创业、副业、职业、选题、惠民六类归档，只留标题和链接、不搬人家正文；09:30 和 17:00 再各跑一趟，免得早上的条目被源站挤出列表。挑出来的料交给主编。"
actions:
  - { id: rss-fetch, mode: reference, params: { sourceChannel: news-feed, maxAgeHours: 24 } }
  - { id: denoise, mode: reference, params: {} }
  - { id: dedupe, mode: reference, params: { semantic: true } }
  - { id: classify, mode: reference, params: {} }
  - { id: archive, mode: reference, params: { channelPrefix: news } }
locale: zh-CN
---
