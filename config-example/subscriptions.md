---
schema: 1
kind: subscriptions
subscriptions:
  - username: example-subscriber
    enabled: true
    channels:
      - example-channel
    deliverer: example-webhook
    target: SUBSCRIBER_TARGET
    maxItemsPerChannel: 5
    maxItemsTotal: 12
    profile: 通用读者，关注科技与生活
---

# subscriptions.md 说明

- 唯一键是 `username`，必须与 `users.md` 里的用户对应；改键会让老配置失效。
- `target` 因渠道而异：`smtp` 是收件邮箱（写错会在保存时被拒），其余渠道只是标记。
- `maxItemsPerChannel` / `maxItemsTotal` 的 0 表示**不限**（默认把窗口内去重后的候选全送）；
  只有应急时才填正数当安全阀，不要拿它日常治空。
- `profile` 会进入个性化 prompt。**示例必须中性**，不得出现任何具体家庭情况
  （人数、收入、年龄、住址等）—— 这是项目禁入清单明令改写的一项。
- 每个订阅者一条；订阅者数据本身属于私有信息，只在 config/ 内维护。
