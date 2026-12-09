---
kind: deliverers
schema: 1
deliverers:
  - id: wechat
    type: wechat
    enabled: true
    format: markdown
    url_enc: REPLACE_WITH_ENCRYPTED_URL
    sendkey_enc: REPLACE_WITH_ENCRYPTED_KEY
---

# deliverers.md 说明

- `url_enc` / `sendkey_enc` 同样是密文，密钥来自 `MEOW_SECRET`。
- `type` 对应一个 deliverer 插件；第三方可以自带新的投递渠道（二期）。
- 示例不出现任何真实的推送地址与 key。
