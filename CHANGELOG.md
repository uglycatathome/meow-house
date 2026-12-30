# 变更记录

格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；
版本号走 semver，插件协议版本是另一个数字（`apiVersion`）。

## 未发布

### 部署

- `docker-compose.yml` 补上 `./research:/app/research:ro` 挂载（`.dockerignore` 同步排除
  `research`）：投资猫公开快照不进仓库也不进镜像。缺这一卷时，餐厅电视的
  `/api/invest/*` 会 503（首页提示「今天的日报还没送到」），投资猫 18:00 的两步日更也会
  因 `ENOENT .../market_state.json` 全部失败。

### 餐厅电视

- `/api/invest/daily` 不再只回「熊市 · 正常」两个词：按快照字段拼「市场环境 / 当前温度 /
  免责」三行（缺数值时退短句）；`/api/invest/position` 没有 `label` 时按权益/红利/债券
  三档配比拼一句。页面把仓位行插在免责之前，最后一行仍作小字备注。新增
  `tests/core/routes/invest.test.ts` 覆盖拼句、降级与 503。

### 首页与台词

- 手机竖屏（≤600px）视觉优化，桌面不变：对话纸不再按「最长文案 + 五项选项」锁死
  高度（竖屏按实际内容收放，长回答照常长高），标题条横贯纸面、关闭按钮嵌在右端、
  正文两侧等宽；底部菜单从瓦片边框改为细边圆角浮条（房间 4×2、操作一排居中）；
  选项提示语整块换行不再被拆字；信息卡、配置/电视弹层与家具面板统一细边圆角。
- 六只猫的招呼语与自我介绍重写为日常口语（`agent.md` 的 `copy`，去掉指标口径与
  流程术语），并重算 `plugin.json` / `plugins.lock.json` / `web/roster.*`。

### 订阅地址与插件体检

- 订阅的「个人情况」改为**选填**：控制台不再因为留空挡住保存；留空时定制建议按通用口味生成
  （服务端 schema 本来就是可空，这次只是把界面的硬校验去掉）。3D 小屋的订阅表单文案同步标注「选填」。
- 订阅允许**不给收件地址**：`deliverer.requiresTarget: false` 的投递器插件（固定群机器人）
  保存订阅时 target 可以留空；内置三种渠道与需要地址的插件仍会被拦下并说明原因。
  订阅选项接口（`/api/subscription-options`、`/api/deliverers`）与本人订阅视图一并带上
  `requiresTarget`，控制台据此去掉必填与占位文案。
- 顺带放宽两处历史包袱：`config/subscriptions.md` 的 `target` 允许为空；
  已发送记录里的 `deliveries[].target` 也允许为空（否则自带收件人的渠道投递成功后，
  写回的数据下次读取会解析失败）。
- `meow doctor` 新增「插件清单」检查：缺 `plugin.json`、JSON 写坏、`id` 与目录名不一致、
  清单声明的 `entry` / `panel` 不存在，都点名到具体目录并让退出码非零。
  这一项与 lock 检查分开——lock 管内容指纹，管不了「清单本身能不能读」。

### 工程与文档

- 四个包补上 README（npm 包页面此前显示「no README」）：各自说明用途、最小示例、
  扩展点与边界，不重复仓库文档。
- 控制台「发送渠道」：投递器清单坏掉时把错误逐条摆出来；渠道指向未安装的插件时
  打「插件未安装」标记，不再只能靠「测试发送」失败才发现。
- CI 补上派生文件漂移门禁：`manifests:check` / `lock:check` / `roster:check`
  （「忘了重算就上线」不再只写在文档里）。

### `@meow-house/testkit` 假宿主重写

- `createFakeHost` 不再模拟旧版 HTTP 客户端（那种形状内核早就不认了），改成在内存里
  重放**内部接口**：`/context` `/log` `/state` `/data` `/ai` `/prompt` `/secret/:name`
  `/sources` `/memory` `/subscriptions` `/sent` `/outbox` `/outbox/:id/deliver`
  `/delivery/daily|weekly` `/logs/summary`。路径、状态码与返回体都对齐
  `packages/core/src/routes/internal.ts`。
- 权限判定用 SDK 的同一份 `PermissionSet`：没声明就 403，并记进 `denials`；
  `secret:` **先判权限再查登记**（403 与 404 不会互相泄露）。
- 新增 `host.run(fn, { input, action, agentId, … })`：把运行绑定装上，
  插件的默认导出可以原样跑（`await host.run(() => action())`）；
  也提供 `secrets` / `records` / `batches` 预置与 `writes` / `logs` / `secretsRead` /
  `deliveries` / `memories` / `states` 断言面。
- 协作类接口（`/agents`、`/changes`、动作源码）**明确报「假宿主没实现」**，
  不静默返回空；要测那类逻辑请用真实 `createHouse()` + `app.inject()`。
- 破坏性：删掉 `FakeHost.client`（旧的 `@meow-house/sdk` `createHostClient` 形状）。
  0.x 阶段先对齐真内核，比留一个「测得过、装上挂」的假客户端更有用。

### 投递器插件（`kind: deliverer`）

- 第三方可以往「发送渠道」里加一种新渠道：清单 `kind: "deliverer"` + `entry` +
  `apiVersion: 2`，入口默认导出 `deliver(input, ctx)`，在内核的**独立子进程**里跑。
- 配置里新增 `type: plugin`：`plugin` 指插件 id，`options` 只放非密钥配置；
  密钥走 `config/secrets.md` + `ctx.secret('<名字>')`（复用 `secret:` 的权限闸门与审计）。
- 失败语义三态打通：正常返回 = 成功；抛普通 `Error` = 重试（最多 3 次）；
  抛 `DeferredDeliveryError` = 暂时发不出，**不消耗重试次数**。
- 清单可选 `deliverer.requiresTarget`（默认 `true`）：`false` 表示渠道自带收件人，
  配置与「测试发送」都不再要求地址。
- 单次投递 30 秒 / 128MB，超时会被杀掉；声明 `net:` 才能出网（与动作同一道闸门）。
- 内核新增 `DelivererRegistry`（扫两个根、入口必须在插件目录内、坏插件沿用上一版）；
  控制台「发送渠道」页签可选 plugin 类型并编辑 options（JSON）。
- **修掉一个 NetGuard 的真 bug**：Node 22 会把 `net.Socket#connect` 的多参数调用
  归一化成一个包装对象，旧实现读成 `localhost:0`——结果「声明了 `net:` 也连不出去」。
  现在会拆开这一层；子进程报错也会带上 `cause`，不再只剩一句 `fetch failed`。

### 面板插件（`kind: panel`，最小实现）

- 第三方插件可以带一块静态面板：清单写 `panel: "dist/panel.html"`，
  宿主按 `/plugins/<id>/<version>/...` **版本化托管**（`private, immutable` 一年），
  换内容必须换 URL。
- 页面在 `sandbox="allow-scripts allow-forms"` 的 iframe 里跑（**没有同源权限**），
  只能通过 `meow: 1` 的 postMessage 与宿主对话：`ready` / `resize` / `fetch`。
  `fetch` 只放行 GET + 只读白名单（health / roster / agents / home skills+overview / admin logs）。
- **只有管理员能打开**：入口在 3D 小屋「技能书架」底部的「插件面板」。
  装一块面板 = 让它以管理员的会话读那几个只读接口，安装时自行判断来源。
- 内核新增 `PanelRegistry`（扫两个根、校验入口在插件目录内、坏面板记错不拖垮小屋）；
  `/api/panels` 返回元数据；`npm run lock` 无需改动（指纹本来就按 kind 收）。
- **协议收紧**：`kind: 'panel'` 强制 `apiVersion: 2`（面板此前从未落地，无兼容成本）。
- `meow plugin add` 装 panel 时校验 `panel` 文件确实在包里，避免「列表里有、点开 404」。

### 维护

- `npm run pack:verify` 兼容 npm 11 的 `pack --json` 新输出（按包名索引的对象），
  并给命令本身加引号（node 装在带空格的 Program Files 下时不会再被 cmd 截断）。

## 0.2.0 — 2026-12-11（补记：与上方同批发布）

`secret:` 接了：插件终于能读房主**显式登记**的密钥，而不用再让投递器代劳。
下面这批改动与上面的「插件协议 v2」一起打进了 **npm 上已发布的 0.2.0**。

### 插件能力

- `secret:<名字>` 从「词表里有、实现没有」变成真闸门：
  `ctx.secret('push-key')` 经 IPC 走到内部路由，宿主贴票、判权限、返回明文。
- 密钥存在**新的** `config/secrets.md`（`schema: 1` / `kind: secrets`），控制台多了
  「插件密钥」页签；列表只回掩码，留空表示沿用旧密文。
- **provider 的 `api_key` 与投递器凭据不在这本子里**，`secret:` 读不到——给了插件明文，
  它就能绕开配额与账本直接打模型、绕开队列直接发信，那是把已有的闸门拆掉。
- 名字钉死成 `[a-z0-9][a-z0-9._-]*`（`SECRET_NAME_PATTERN`，SDK 定义一次、内核与 CLI 共用）：
  写错形状在**安装时**就报「读不懂的权限」，而不是运行时静默 403。**没有 `secret:*`。**
- 两条失败面分开：403 = 清单没声明（改插件）；404 = 房主没登记（找房主）。
  权限判定在查钥匙之前，所以「这个名字存不存在」不会因为它而漏出去。

### 审计

- 新增 `secret.read` 事件：记名字与 agent/runId，**不记内容**；同一班重复读同一把只记一条。

### 插件协议

- **v1 的弃用窗口写死了**：`PLUGIN_API_DEPRECATIONS` 登记「v1 自 0.2.0 起弃用、0.3.0 起拒绝」
  与迁移说明；`meow plugin add` 装 v1 会打印具体版本号。
- 一条测试盯着它：内核版本一旦升到 `removedIn` 而 `SUPPORTED_PLUGIN_API_VERSIONS` 里还留着
  该版本，就红——**到点不翻会失败**，不靠谁记得。
- 拒绝时的报错按「不再接受」措辞并给迁移路径，与「读不懂的版本」分开。

### 两个扫描根（内置 / 外挂）

- 内置根固定在镜像里（`<房根>/plugins/builtin`），锁是仓库的 `plugins.lock.json`；
  `MEOW_PLUGINS_DIR` 从此只表示**外挂**根（卷上的第三方插件），有自己的一份锁
  （`MEOW_LOCK_FILE` 或卷上 `plugins.lock.json`，**不再**退到房根那份）。
  P5 的「把内置整份挂到卷上」用法退役；两者指到同一目录时按单根处理，不至于当场炸。
- **跨根同 id 拒绝启动**，报错指出两条路径——第三方包不能悄悄顶掉内置猫。
- 加载器与路由不再拿「根 + id」拼路径：每个插件记住自己来自哪个根（`dirOf`），
  所以「外挂的猫引用内置动作」仍然成立。
- `meow plugin add` 装外挂根，装前就挡掉与内置同 id 的包；`meow doctor` 逐根报目录与指纹
  并单独检查跨根重名；`npm run roster` 部署时收两个根，`roster:check` 只认仓库。
- 控制台新建的动作/猫、医生猫的修复都写「可写的那个根」（有外挂写外挂），
  内置在镜像里只读时不会写出一半。

## 0.2.0 — 2026-12-11

插件协议升到 **v2**：猫的自我介绍跟着插件走，加一只猫不再需要改宿主的文件。

### 插件协议 v2

- 清单新增 `copy`（`room` / `greeting` / `intro`）与 `portrait`（固定 `portrait.webp`），
  仅 `kind: agent` 且 `apiVersion: 2` 可用；房间代号按 3D 场景（`L/K/D/B/H/S/G`）校验。
- **v1 仍然接受**（弃用窗口）：v1 的猫没有 `copy`，台词只能由房主写进 `web/cat-copy.js`；
  `meow plugin add` 装到 v1 的猫会提示一句，不拦安装。
- 内置六只猫的台词从 `web/cat-copy.js` 迁进各自 `agent.md` 的 `copy` 块，
  由生成器派生进 `plugin.json`（同时把 24 份清单的 `apiVersion` 提到 2）。

### 名册与立绘

- 内容来源分三层：`web/cat-copy.js` 覆盖（逐字段）> 插件自带的 `copy` > 派生默认。
- `npm run roster` 把插件里的 `portrait.webp` 复制到 `web/assets/portraits/<id>.webp`
  （访客零 `/api` 请求，首页只能读静态资源）。
- `buildRoster` 分 strict / loose 两档：仓库门禁严格（缺台词、缺立绘、覆盖表里留着已删的猫都报错），
  部署时宽松（只警告）——卷上只装第三方插件是正常状态，不该让部署失败。
- `web/cat-copy.js` 现在是**空的可选覆盖表**：房主想改哪条写哪条。

### 其它

- `roster.json` 的 `apiVersion` 跟协议走（1 → 2）；`roster.js` 内容不变。
- 包版本 0.2.0；SDK / 内核 / CLI 同步。

## 0.1.0 — 2026-12-11

第一个可以给别人用的版本。内核、SDK、CLI、模板与文档都能发布。

### 内核

- 调度 → 运行器 → 动作执行器的完整链路：`timeout / tokens / outputBytes / memory` 四类配额。
- **每个动作一个独立子进程**：独立产物、串行执行、一次性票（票由宿主代贴，不下发子进程）。
- **`net:` 是真闸门**（`fetch` + `net.Socket#connect`），拒绝发生在连接建立之前。
- **`memory` 按插件计量**：子进程自报 RSS 峰值，超限 `SIGKILL`。
- 数据 / 模型 / 投递三处单点权限闸门，越权记 `internal.denied`。
- 插件目录可挂到卷上（`MEOW_PLUGINS_DIR` / `MEOW_LOCK_FILE`），按内容哈希增量构建。
- `plugins.lock.json` 指纹表：产物被改或被塞入未登记插件时拒绝启动；
  插件被卸载只警告（合法动作）。
- 3D 首页名册由插件派生（`npm run roster` → `web/roster.json` / `roster.js`），
  访客仍然零 `/api` 请求。

### 包

- `@meow-house/sdk` 0.1.0：清单校验、权限解析、宿主客户端、运行绑定、
  清单/指纹（`lockfile.ts`）与插件位置解析（`locate.ts`）——内核与 CLI 共用同一份。
- `@meow-house/testkit` 0.1.0：`createFakeHost`、`checkContract`。
- `@meow-house/cli` 0.1.0：`new` / `plugin add|list|remove` / `doctor` / `dev` / `boundary` / `typecheck`。
- `@meow-house/core` 0.1.0：上述内核。

### 工具与流程

- 四个包都按构建产物发布（`exports` → `dist`，`files` 只带 `dist`），
  `npm run pack:verify` 会把四个 tarball 真的装进一个干净目录再 import 一遍。
- `docs/plugin-guide.md`（第三方作者视角）、`CONTRIBUTING.md`（DCO）、`SECURITY.md`、
  `NOTICE` 与第三方许可文件补齐。
- 模板 `hello-cat` 随 CLI 发布，`meow new` 离线可用。

### 已知限制

见 `docs/plugin-guide.md` §9：`net:` 只拦 TCP；插件能直接读文件系统；
`secret:` 未接通；新增猫需要补台词与立绘；没有签名。
