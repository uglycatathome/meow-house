# 变更记录

格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；
版本号走 semver，插件协议版本是另一个数字（`apiVersion`）。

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
