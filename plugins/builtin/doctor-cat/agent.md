---
schema: 3
id: doctor-cat
cat:
  # 「雪团」不是品种，名牌上写着不像猫的名字。改用真实品种「伯曼」：
  # 白毛、蓝眼、浅灰褐重点色、四只白手套，是"值夜班的温柔医生"最贴的形象，
  # 也和投资猫的布偶、管家的缅因区分得开（三种长毛猫各占一色）。
  name: 伯曼
  role: 诊疗师
  breed: 伯曼
  palette: { coat: "#e8e2d9", accent: "#7fb3d5" }
triggers:
  - event: agent.sick
  - manual: true
limits: { timeoutSec: 600, retries: 0, maxConcurrent: 1, misfire: skip }
ai: { provider: deepseek, model: deepseek-ai/DeepSeek-V4.1-Flash-1017, temperature: 0.2 }
io: { read: [], write: [] }
# 3D 小屋里的自我介绍。跟着插件走，换一座小屋不用房主再写一遍（apiVersion 2）。
copy:
  room: G
  greeting: "（打了个哈欠，还是爬起来了）谁不舒服？"
  intro: "我是诊疗师。不排班，只在某只猫连续失败、调度卡住或状态坏掉的时候被叫醒：查日志、把那一班重跑回来、修好再记一笔。修不动就叫人，不硬撑。"
actions:
  - { id: triage, mode: reference, params: {} }
  - { id: diagnose, mode: reference, params: {} }
  - { id: patch, mode: reference, params: {} }
locale: zh-CN
---
