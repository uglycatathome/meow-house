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

## 动作插件的清单是**派生**出来的

`actions/<id>/plugin.json` 不许手写，跑生成器：

```bash
npm run manifests         # 从 action.md 重新生成 18 份 plugin.json
npm run manifests:check   # 只校验（CI 与测试用，有漂移就非零退出）
```

分工是刻意的，两边各管一半：

| 文件 | 管什么 | 谁在读 |
| --- | --- | --- |
| `plugin.json` | 身份（id/kind/apiVersion/version/name）+ 入口 + 能力声明 | 安装器、`plugins.lock.json`、第三方分发 |
| `action.md` | 运行行为：room / params / io / ai / onError / script / prompt | 内核解析动作（P2 未改动这条路径） |

理由很直白：清单是「安装时给用户看的授权清单」，它说谎比没有更糟。参数、频道、
提示词都只写在 `action.md` 里，清单再由它推出来，两边就不可能对不上——
`tests/plugin/manifests.test.ts` 逐字比对磁盘上的清单与派生结果，改动作忘了跑生成器就红。

### 权限字符串怎么来的

- `io.read` 一项一条 `data:read:<频道>`，`io.write` 一项一条 `data:write:<频道>`；
- **模板原样保留**（`data:write:{{channelPrefix}}-invest`）：这确实是动作的影响范围，
  P3 做闸门时按参数展开，现在先不假装它是具体频道；
- `ai:call` 看三处任一：`action.md` 声明了 `ai`、源码里出现 `callAI(`、或它只有 prompt
  （提示词动作由 SDK 代调模型）。只看 `ai` 字段会漏掉 `patch` 这种「脚本自己调模型」的；
- `net:` 只给真有 `fetch(` 的动作（目前只有 `rss-fetch`），给 `net:http://` 与
  `net:https://` 两个前缀——源地址在 config 里，清单不可能写死域名。

### 现在的权限还只是声明，不是闸门

三处已知缺口，P3 收权限时一起补：

1. 内核仍按 `action.md` 的 io 校验，**不读** `plugin.json` 的 permissions；
2. 权限词表里没有「看别的猫的源码 / 提变更」这类内部协作能力，`triage`、`diagnose`、
   `patch` 靠的还是服务端角色闸（`doctor-cat` / `butler-cat`），清单显示 0 项权限；
3. 动作在内核进程里跑，能直接 `import 'node:fs'` 与 `fetch()`。`net:` 声明只是把
   意图写下来，拦不住任何东西 —— 这是当前最大的越权面，P3/P4 解决。

## 分发

- 官方内置：`@meow-house/plugin-<id>`，同仓 `plugins/builtin/`。
- 第三方：`meow-plugin-<name>` 或 `@scope/meow-plugin-<name>`，走 npm。
- 版本锁定在 `plugins.lock.json`（唯一真相），内核启动时校验 lock 与实际产物一致，
  不一致拒绝启动。

> 当前处于 **P2**：动作插件已开始落地。18 个内置动作各自有了 `plugin.json`
> （写在 `actions/<id>/` 里，随目录一起迁到 `plugins/builtin/` 是下一步），
> `plugins.lock.json` 与品种唯一性校验还没做。
