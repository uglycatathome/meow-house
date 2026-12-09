---
kind: users
schema: 1
users:
  - id: owner
    display_name: Owner
    role: admin
    status: active
    password: REPLACE_ME
    created_at: "2026-01-01T00:00:00.000Z"
---

# users.md 说明

- `password` 是**散列后的密文**，不是明文；首次启动由内核生成一次性密码并提示修改。
- 示例里的 `REPLACE_ME` 只是占位，内核加载时会拒绝并把用户置为不可登录。
- 真实 `config/users.md` 属于禁入清单第一项（用户与订阅数据），永不进仓。
