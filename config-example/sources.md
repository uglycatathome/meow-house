---
schema: 1
kind: sources
sources:
  - id: example-rss
    channel: example-inbox
    type: rss
    title: 示例 RSS 源
    url: https://example.com/feed.xml
    enabled: true
    max_items: 20
    max_age_days: 7
    tags:
      - example
---

# sources.md 说明

- `type` 支持 `rss` / `atom` / `jsonapi` / `web_list`；新增抓取器要走 action 插件，不改内核。
- `channel` 必须指向 `channels.md` 里存在的频道。素材通常进 `zone: inbox` 的频道，
  加工后的成品才写 `zone: channels`。
- `url` 只写公开地址，不要在示例里出现内网或带 token 的地址。
- `max_items` / `max_age_days` 是单源上限与时效窗口，抓取方据此截断。
- 抓取行为由 `plugins/builtin/rss-fetch` 这类 action 插件实现（P2 起）。
