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

  # 投递器插件（第三方渠道）：options 只放非密钥配置，
  # 密钥请在 config/secrets.md 里登记，插件用 ctx.secret('名字') 读。
  - id: example-plugin
    type: plugin
    plugin: example-push
    enabled: false
    options:
      channel: ops
---

# deliverers.md 说明

- 三种内置类型：`smtp`（`options.host/port/secure/user/pass_enc/from`）、
  `serverchan`（`options.sendkey_enc`、可选 `baseUrl`）、
  `webhook`（`options.url_enc` + `format: markdown|json`）。
- `type: plugin` 交给投递器插件（`kind: 'deliverer'`）发送：`plugin` 是插件 id，
  `options` 是非密钥配置（原样传给插件）。
- `*_enc` 都是密文，主密钥来自 `MEOW_SECRET`；占位符解不开，控制台会标「未配置」。
- 示例不出现任何真实的推送地址与 key。
