---
kind: channels
schema: 1
channels:
  - id: example-channel
    title: 示例频道
    description: 这是一条示例频道，真实频道写在 config/channels.md（永不进仓）
    zone: Asia/Shanghai
    send_at: "08:30"
    retention: 30
    subscribable: true
---

# channels.md 说明

- 一个频道 = 一类内容的归属；记录落在 `data/channels/<id>/`。
- `retention` 为保留天数，超期由 housekeeping 清理。
- `send_at` 是日报的期望投递时刻（HH:mm），时区取 `zone`。
- 本文件是**示例**。真实文件在 `config/channels.md`，被 `.gitignore` 排除，
  边界门禁会阻止它进仓。
