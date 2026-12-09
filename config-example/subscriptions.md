---
kind: subscriptions
schema: 1
subscriptions:
  - id: example-subscriber
    enabled: true
    channels:
      - example-channel
    deliverer: wechat
    target: SUBSCRIBER_TARGET
    maxItemsPerChannel: 5
    maxItemsTotal: 12
    profile: 通用读者，关注科技与生活
---

# subscriptions.md 说明

- `target` 是投递目标（渠道标识），真实值不进仓，用占位符。
- `profile` 会进入个性化 prompt。**示例必须中性**，不得出现任何具体家庭情况
  （人数、收入、年龄、住址等）—— 这是项目禁入清单明令改写的一项。
- 每个订阅者一条；订阅者数据本身属于私有信息，只在 config/ 内维护。
