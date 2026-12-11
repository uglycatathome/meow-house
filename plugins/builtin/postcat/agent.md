---
schema: 3
id: postcat
cat:
  name: 暹罗
  role: 邮差
  breed: 暹罗
  palette: { coat: "#e8dcc8", accent: "#5b4a3f" }
triggers:
  # 邮差没有任何固定 cron。两次投递时刻完全由用户在「配置 → 站点」设定：
  #   delivery.daily  → 日报（默认每天 08:00）
  #   delivery.weekly → 投资周报（默认周六 10:00，线上周二 19:00）
  # 由 Scheduler.dynamicCron 按 site.md 生成，改完 reload 即重建。
  #
  # 刻意不挂 08:10 / 10:30 / 13:00 / 20:00 兜底班（2026-12-02 删除）：
  # 它们会在用户没有订阅的时刻投递，收到消息的人无法解释「为什么是这时候」。
  # 漏跑交给 delivery/watchdog.ts——它只补**同一封**、并记 delivery.nudge，
  # 健康报告据此写「投递兜底补跑 N 次（整点班次漏跑）」，问题看得见但不会多出消息。
  - manual: true
limits: { timeoutSec: 900, retries: 1, maxConcurrent: 1, misfire: run_once }
ai: { provider: deepseek, model: deepseek-ai/DeepSeek-V4.1-Flash-1017, temperature: 0.2 }
# 读 invest-weekly 是为了把周报正文取出来排进信箱（weekly-enqueue）。
# 顺带满足 /api/internal/subscriptions 的门槛：read 非空才看得见订阅者。
io: { read: [invest-weekly], write: [] }
# 3D 小屋里的自我介绍。跟着插件走，换一座小屋不用房主再写一遍（apiVersion 2）。
copy:
  room: H
  greeting: "信我背好了，就等发车。"
  intro: "我是邮差。只在你设的两个时刻出车：每天那封日报，和每周那封周报，时间都在「配置 → 站点」里改。队列里没到点的信，我一封都不提前发；发不出去会留底重试，三次都不成才记失败，不会悄悄吞掉。"
actions:
  # 顺序是「先排周报、再发到点的」：动态 cron 那一班先把队列里的周报正文刷成本周最新，
  # 紧接着 deliver-outbox 就把它发出去，避免漏跑时发到上周那份。
  # 其余班次先排（计划时间由配置算出，未到点不会发），再由 deliver-outbox 发日报。
  - { id: weekly-enqueue, mode: reference, params: { channel: invest-weekly } }
  - { id: deliver-outbox, mode: reference, params: {} }
locale: zh-CN
---
