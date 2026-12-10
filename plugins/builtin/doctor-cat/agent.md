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
actions:
  - { id: triage, mode: reference, params: {} }
  - { id: diagnose, mode: reference, params: {} }
  - { id: patch, mode: reference, params: {} }
locale: zh-CN
---
