---
schema: 1
kind: deliverers
deliverers:
  - id: example-webhook
    type: webhook
    enabled: true
    options:
      url_enc: REPLACE_WITH_ENCRYPTED_URL
      format: markdown

  - id: example-serverchan
    type: serverchan
    enabled: false
    options:
      sendkey_enc: REPLACE_WITH_ENCRYPTED_KEY
---

# deliverers.md 说明

- 三种内置类型：`smtp`（`options.host/port/secure/user/pass_enc/from`）、
  `serverchan`（`options.sendkey_enc`、可选 `baseUrl`）、
  `webhook`（`options.url_enc` + `format: markdown|json`）。
- `*_enc` 都是密文，主密钥来自 `MEOW_SECRET`；占位符解不开，控制台会标「未配置」。
- 二期起，新的投递渠道以 deliverer 插件形式加入，内核不为此改代码。
- 示例不出现任何真实的推送地址与 key。
