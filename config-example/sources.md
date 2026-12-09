---
kind: sources
schema: 1
sources:
  - id: example-rss
    channel: example-channel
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

- `type` 目前支持 `rss`；新增抓取器要走 action 插件，不改内核。
- `url` 只写公开地址，不要在示例里出现内网或带 token 的地址。
- 抓取行为由 `plugins/builtin/rss-fetch` 这类 action 插件实现。
