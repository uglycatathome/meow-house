---
schema: 1
kind: users
users:
  - username: owner
    display_name: Owner
    role: admin
    status: active
    password: REPLACE_ME
    created_at: '2026-01-01T00:00:00.000Z'
---

# users.md 说明

- 唯一键是 `username`（订阅、审计、日志归属都用它），不是 `id`。
- `password` 是**散列后的值**，不是明文；首次启动由内核生成一次性口令并提示修改。
- 示例里的 `REPLACE_ME` 只是占位，登录时必然失败 —— 这是有意为之，
  避免示例账号被人当成可用后门。
- 真实 `config/users.md` 属于禁入清单第一项（用户与订阅数据），永不进仓。
