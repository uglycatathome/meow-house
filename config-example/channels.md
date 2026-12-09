---
schema: 1
kind: channels
channels:
  - id: example-inbox
    title: 示例素材
    description: 抓取来的原始条目，未加工；7 天后由 housekeeping 清掉
    zone: inbox
    retention: short
    subscribable: false

  - id: example-channel
    title: 示例频道
    description: 可订阅的成品频道，记录落在 data/channels/example-channel/
    zone: channels
    retention: normal
    subscribable: true
    send_at: 每天 08:00
---

# channels.md 说明

- 字段取值必须与 schema 1 一致：`zone` 是 `inbox / channels / outbox / sent / archive`，
  `retention` 是 `short / normal / forever`（**不是天数**），`send_at` 是给人看的文案。
- `zone: inbox` 的频道是素材缓冲区，7 天后自动删除；`zone: channels` 超期（默认 90 天）
  移进 `data/archive/`，`retention: forever` 永不归档。
- `send_at` 只用于界面展示。真实投递时刻在 `site.md` 的 `delivery.daily` / `delivery.weekly`，
  两处改动必须一起改，否则界面写的时间和实际发送时间会对不上。
- 本文件是**示例**。真实文件在 `config/channels.md`，被 `.gitignore` 排除，
  边界门禁会阻止它进仓。
