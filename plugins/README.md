# 插件

**内核是插座，插件是电器。** 内核只提供六件事：定时、存取、投递、调模型、记账、验权限。
猫和它们的技能都是插件，谁写的都行，插上就用，拔了不影响别人。

## 四类扩展点

| kind | 作用 | 首期 |
| --- | --- | --- |
| `action` | 一步处理（抓取、去噪、分类、归档、入队…） | 是 |
| `agent` | 一只猫（cron + 若干 action + 自己的 io） | 是 |
| `panel` | 3D 小屋家具面板（iframe 沙箱） | 是（最小实现） |
| `deliverer` | 投递渠道（微信、邮件、webhook） | 二期 |

## 硬规则

1. **内置插件也走插件协议。** `plugins/builtin/` 里的猫不允许 `import '@meow-house/core'`，
   只能用 `@meow-house/sdk`。否则 SDK 一定会腐烂，第三方第一次上手就撞墙。
2. **一个品种 = 一个 agent。** `breed` 是 agent 的唯一键（`tabby` / `british-shorthair` /
   `siamese` / `ragdoll` / `maine-coon` / `birman`），不是绰号。第三方新增 agent 必须用
   一个尚未被占用的品种；重复品种会被加载器拒绝。
3. **插件不碰文件系统、拿不到 `MEOW_SECRET`。** 只有按权限裁剪的短期 token，
   经 HTTP 调内核。

## 目录形状

```
plugins/builtin/tabby/
├─ package.json        # "meow" 字段或独立 plugin.json 声明清单
├─ src/index.ts        # entry
├─ fixtures/           # 固定输入 → 快照输出，改插件只跑自己的
│  ├─ case-1/input.json
│  └─ case-1/expected.json
└─ dist/panel.html     # 仅 panel 类
```

## 清单示例

```jsonc
{
  "id": "tabby",
  "kind": "agent",
  "apiVersion": 1,
  "version": "0.1.0",
  "name": "虎斑猫",
  "breed": "tabby",
  "cron": "0 30 7 * * *",
  "permissions": ["data:read:news-*", "data:write:digest", "ai:call", "net:https://api.example.com"]
}
```

清单校验用 `@meow-house/sdk` 的 `validateManifest`，内核侧调用的是同一个函数——
作者本地通过即可认为内核也通过。

## 分发

- 官方内置：`@meow-house/plugin-<id>`，同仓 `plugins/builtin/`。
- 第三方：`meow-plugin-<name>` 或 `@scope/meow-plugin-<name>`，走 npm。
- 版本锁定在 `plugins.lock.json`（唯一真相），内核启动时校验 lock 与实际产物一致，
  不一致拒绝启动。

> 当前处于 P0：本目录只有说明，插件协议在 P2 落地。
