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
plugins/builtin/
├─ tabby/              # 一只猫（kind: agent）
│  ├─ plugin.json
│  ├─ agent.md         # 运行行为：triggers / limits / io / actions
│  └─ prompt.md
├─ rss-fetch/          # 一个动作（kind: action）
│  ├─ plugin.json
│  ├─ action.md        # 运行行为：room / params / io / ai / script / prompt
│  └─ main.ts
└─ panels/…            # panel 类后续同层加入
```

**平铺，不按 kind 分子目录**：动作与猫住在同一个父目录，靠清单的 `kind` 区分。
加载器会跳过不是自己那一类的目录（有清单看 `kind`，没清单看有没有 `action.md`/`agent.md`），
所以「把猫和动作分开扫」不会互相报错。

## 清单示例

```jsonc
{
  "id": "tabby",
  "kind": "agent",
  "apiVersion": 2,
  "version": "0.1.0",
  "name": "虎斑猫",
  "breed": "tabby",
  "permissions": ["data:read:news-*", "data:write:digest", "ai:call", "net:https://api.example.com"]
}
```

清单校验用 `@meow-house/sdk` 的 `validateManifest`，内核侧调用的是同一个函数——
作者本地通过即可认为内核也通过。

**`cron` 可选，触发器以 `agent.md` 为准**：一只猫的班次可能是复数（内置的记者猫三个
cron + 手动），也可能一个固定 cron 都没有（邮差的班次由 `site.md` 的投递时刻生成）。
单值字段表达不了这两种情况，所以内置猫的清单里不写它。

## 清单是**派生**出来的

`plugins/builtin/<id>/plugin.json` 不许手写，跑生成器：

```bash
npm run manifests         # 从 action.md / agent.md 重新生成 24 份 plugin.json
npm run manifests:check   # 只校验（CI 与测试用，有漂移就非零退出）
```

分工是刻意的，两边各管一半：

| 文件 | 管什么 | 谁在读 |
| --- | --- | --- |
| `plugin.json` | 身份（id/kind/apiVersion/version/name/breed）+ 入口 + 能力声明 + 猫的自我介绍（`copy`） | 安装器、`plugins.lock.json`、名册、第三方分发 |
| `action.md` / `agent.md` | 运行行为：room / params / io / ai / triggers / script / prompt / copy | 内核解析动作与猫（P2 未改动这条路径） |

理由很直白：清单是「安装时给用户看的授权清单」，它说谎比没有更糟。参数、频道、
提示词都只写在 `action.md` 里，清单再由它推出来，两边就不可能对不上——
`tests/plugin/manifests.test.ts` 逐字比对磁盘上的清单与派生结果，改动作忘了跑生成器就红。

### 猫的清单：品种 + 组合出来的能力

- `breed` 由 `agent.md` 的中文品种映射成 slug（`狸花→tabby`、`英短→british-shorthair`、
  `暹罗→siamese`、`布偶→ragdoll`、`缅因→maine-coon`、`伯曼→birman`）。**没登记的品种直接报错**，
  不允许「顺手加一个」——slug 一旦发出去就是第三方插件的唯一键。
- `permissions` = 自己的 io + 它引用的每个动作的 permissions 并集。猫跑起来就是替这些动作
  申请能力，只写自己的 io 会漏掉 `ai:call` 与 `net:`，安装时看到的授权清单就成了半张。
- 品种唯一性由名册在加载期检查：同一个 slug 装第二只，后来者被拒并记
  「品种 tabby 已被 xxx 占用」。**只对声明了 `breed` 的插件生效**——老目录里的
  中文品种只是展示名，拿它当键会把「两只猫都写着短毛」误判成重复品种。
- `copy`（房间 / 招呼语 / 自我介绍）由 `agent.md` 的 `copy` 块派生进清单（apiVersion 2）。
  台词跟着插件走：换一座小屋不用房主再写一遍。`web/cat-copy.js` 现在是**可选的覆盖表**——
  房主想改哪条写哪条，没写的用插件自带的。

### 权限字符串怎么来的

- `io.read` 一项一条 `data:read:<频道>`，`io.write` 一项一条 `data:write:<频道>`；
- **模板原样保留**（`data:write:{{channelPrefix}}-invest`）：这确实是动作的影响范围，
  P3 做闸门时按参数展开，现在先不假装它是具体频道；
- `ai:call` 看三处任一：`action.md` 声明了 `ai`、源码里出现 `callAI(`、或它只有 prompt
  （提示词动作由 SDK 代调模型）。只看 `ai` 字段会漏掉 `patch` 这种「脚本自己调模型」的；
- `net:` 只给真有 `fetch(` 的动作（目前只有 `rss-fetch`），给 `net:http://` 与
  `net:https://` 两个前缀——源地址在 config 里，清单不可能写死域名。

### 权限已经是闸门了（P3）

判定只有一份实现（`packages/core/src/permissions/capabilities.ts`），
**三处单点**各自在入口调用它：

| 闸门 | 管什么 | 拒绝时的行为 |
| --- | --- | --- |
| `DataService` | `data:read` / `data:write` | 抛 `PermissionError` → 内部路由 403 + `internal.denied` |
| `AiService` | `ai:call` | **发请求之前**就拒（先判再花钱） |
| `Outbox` | `outbox:read` / `outbox:write` / `outbox:deliver` | 同上，三档分开：能排队 ≠ 能替用户发信 |

路由不再自己判一遍：同一件事判两次，迟早出现「路由放行、服务层拒绝」的分叉。

**数据权限的源头是 `action.md` 的 io，不是清单里的 data 串**。清单里写的是
`data:write:{{channelPrefix}}-invest` 这种模板——安装时给用户看「它会写那一族频道」，
运行时只有参数填完才知道具体频道，拿模板去判只会全拒。其余能力（`ai:call` /
`outbox:*` / `net:` / `secret:`）没有模板，直接读清单。

没有 `plugin.json` 的目录（测试夹具、P2 前的老目录）按「内核信任」放行，可识别
（`CapabilitySet.trusted`）。内置插件目录一律 `requireManifest`，第三方分发由安装器把关。

### 闸门已经在子进程里了（P4）

三个曾经写在这里的「还没有」，现在都有了：

1. **`net:` 真拦得住**：动作跑在独立子进程里，`fetch` 与 `net.Socket#connect` 两条通道
   都装了闸门，拒绝发生在连接建立之前。**仍然拦不住** UDP、DNS 与子进程——
   详见 `docs/plugin-guide.md` §9。
2. **权限词表里没有「看别的猫的源码 / 提变更」**：`triage`、`diagnose`、`patch`
   靠的是服务端角色闸（`doctor-cat` / `butler-cat`），清单显示 0 项权限，
   看着像无害插件——这是安装时最容易被误解的一处（仍未变）。
3. **`memory` 按插件计量**：子进程自报 RSS 峰值，量的是这只插件的用量，不是整座小屋。

## 指纹锁：`plugins.lock.json`

```bash
npm run lock          # 扫 plugins/builtin 生成指纹表（id/kind/version/entry/sha256）
npm run lock:check    # 校验（CI、发版前；任何差异都非零退出）
```

哈希口径写死在内核里（`packages/core/src/plugins/lock.ts`）：文件名 + 内容，
**CRLF 归一成 LF**，并跳过 `runs/`、`memory/`、`node_modules/`、`dist/` 这些运行期目录。
不归一换行，Windows 工作区与 CI 检出就会是两个指纹，lock 永远对不上。

启动时的处置分两类，别合并：

| 情况 | 处置 | 理由 |
| --- | --- | --- |
| 插件目录被删 | error 日志 + 继续启动 | 卸载是合法动作；具体哪只猫起不来由名册逐只报错 |
| 产物与 lock 不一致 / 冒出未登记插件 / lock 本身坏了 | **拒绝启动**（exit 1） | 这不是卸载，是被改过 |

## 分发

- 官方内置：`@meow-house/plugin-<id>`，同仓 `plugins/builtin/`。
- 第三方：`meow-plugin-<name>` 或 `@scope/meow-plugin-<name>`，走 npm，
  装法是 `meow plugin add <包名>@<版本>`（目录与 `.tgz` 也吃）。
- 版本锁定在 `plugins.lock.json`（唯一真相），内核启动时校验 lock 与实际产物一致，
  不一致拒绝启动。安装/卸载会顺带重算这份清单，装依赖时不跑插件的安装脚本。

> **v0.1.0**：18 个动作与 6 只猫住在 `plugins/builtin/`（平铺），清单由
> `action.md`/`agent.md` 派生，`plugins.lock.json` 锁指纹，品种唯一性在名册里校验。
> 第三方插件用 `meow plugin add` 安装（`docs/plugin-guide.md`）。
> **还没做**：`panel` 的最小实现之外的扩展、`deliverer` 类（二期）、插件签名。
