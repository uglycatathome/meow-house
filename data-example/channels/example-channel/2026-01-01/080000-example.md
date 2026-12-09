---
schema: 1
id: 20260101-080000-example
zone: channels
channel: example-channel
agent: example-agent
created_at: '2026-01-01T00:00:00.000Z'
status: ready
retention: forever
priority: normal
deliver_at: null
dedupe_key: sha1:0000000000000000000000000000000000000000
source_url: https://example.com/articles/example
tags:
  - example
supersedes: null
deliveries: []
extra: {}
---

## 示例条目：一条记录长什么样

这是 data-example 的最小样例，仅用于本地跑通「读取 → 索引 → 去重」，不含任何真实内容。

- 目录形状：`data/channels/<channel>/<yyyy-mm-dd>/<hhmmss>-<slug>.md`
- front matter 是 schema 1，字段名与老仓逐一对应；未知字段会被原样保留，不会丢
- `retention: forever`：样例不会被 housekeeping 移进 archive
