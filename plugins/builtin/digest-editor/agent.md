---
schema: 3
id: digest-editor
cat:
  name: 英短
  role: 主编
  breed: 英短
  palette: { coat: "#9aa3ad", accent: "#f2c14e" }
triggers:
  # 只有一班。04:30 而不是 04:00：记者猫 04:00 才开始抓取分类，同分钟启动会读到空频道。
  # 原 10:00 / 17:30 两班 2026-12-02 删除：一天一封之后它们没有出口——
  # 10:00 唯一的作用是把同一条边界稿再判一次（正是"早上说没有、下午又补一条"的来源），
  # 17:30 挑到的料只能顺延到明天，纯烧 token。
  # 漏跑 / 整班失败由 scheduler.catchUpMissed 兜：每 10 分钟扫一次，04:50 前补跑，
  # 比原来的 10:00 班更早，也不会产出第二份内容。
  - cron: "30 4 * * *"
  - manual: true
limits: { timeoutSec: 1200, retries: 1, maxConcurrent: 1, misfire: run_once }
# temperature 0：主编是「判不判」的角色，不是写作。0.3 时同一条边界稿（如 2026-12-02 的
# 食品标签新规）04:30 判不选、10:00 又选中，订阅者先收到「今天没有」再收到补发。
# 措辞的多样性交给 prompt，判定交给确定性的采样。
ai: { provider: deepseek, model: deepseek-ai/DeepSeek-V4.1-Flash-1017, temperature: 0 }
io:
  read: [news-invest, news-startup, news-side, news-career, news-topic, news-life]
  write: []
# 3D 小屋里的自我介绍。跟着插件走，换一座小屋不用房主再写一遍（apiVersion 2）。
copy:
  room: D
  greeting: "（把报纸放下，扶了扶眼镜）今天能上桌的，就一条。"
  intro: "我是主编。04:30 从记者叼回来的标题里挑今天值得看的那一条——默认 1 条、最多 3 条，宁缺毋滥；再按订阅者的身份写一句能直接照做的建议。一天就这一班，实在没料也会说一句，不让订阅者以为我停了。"
actions:
  # 候选默认「0=不限」（2026-12-08）：把 24h 窗口内去重归档后的**全部**条目送主编，
  # 不再按「每类最新 N 条」截断。12-08 政治局会议稿就是被同批晚写几百毫秒的稿挤出前 5、
  # 主编没看到 → 空报。正数只是应急安全阀，别再用它当日常治空手段。
  - { id: subs-collect, mode: reference, params: { lookbackHours: 24, historyDays: 7, maxItemsPerChannel: 0, maxItemsTotal: 0 } }
  - { id: subs-personalize, mode: reference, params: {} }
  - { id: subs-enqueue, mode: reference, params: {} }
locale: zh-CN
---
