# 变更记录

格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；
版本号走 semver，插件协议版本是另一个数字（`apiVersion`）。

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
