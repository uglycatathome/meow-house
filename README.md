# meow-house

**A home for your AI agents.**

一座住着猫的小屋：每只猫是一个 agent，按自己的时刻表醒来，抓取、筛选、写稿、投递，
最后把成果摆在你家门口。内核只做六件事——定时、存取、投递、调模型、记账、验权限；
猫和它们的技能都是插件，谁写的都行，插上就用，拔了不影响别人。

> 状态：**v0.2.0 已发布到 npm**（`@meow-house/{sdk,core,testkit,cli}`，首版人工 2FA 发布）；
> 插件协议 `apiVersion: 2`（`1` 仍接受，弃用中）。
> 每个动作跑在独立子进程里，`net:` 与 `memory` 都是真闸门；插件目录可以挂到卷上，
> 3D 首页的名册由插件派生、访客零 `/api` 请求。
> 想写插件请直接看 **[docs/plugin-guide.md](docs/plugin-guide.md)**。

![meow-house 猫屋首页](docs/meow-house-home.jpg)

## 仓库结构

```
packages/core      内核宿主（Fastify）：调度、数据、投递、AI、权限、日志、SSE、静态站
packages/sdk       插件唯一编程面：清单校验、权限、宿主客户端、指纹与路径解析
packages/testkit   假宿主、契约测试
packages/cli       meow 命令行（含 hello-cat 模板，随包发布）
plugins/builtin    官方插件（与第三方同协议）：18 个动作 + 6 只猫，平铺，靠清单 kind 区分
plugins.lock.json  内置插件指纹表（产物被改则拒绝启动；缺插件则报错继续）
                   第三方插件装在卷上（MEOW_PLUGINS_DIR），有自己的一份锁
web/               3D 门面（roster.json / roster.js 是生成物）
admin/             控制台（React）
config-example/    配置模板（真实 config/ 永不进仓）
data-example/      最小样例数据（真实 data/ 永不进仓）
```

## 本地起跑

```bash
npm install
cp config-example/channels.md config/channels.md   # 其余文件同理
npm run dev          # http://127.0.0.1:3000
```

## 写一个插件

```bash
npx @meow-house/cli new hello-cat
cd hello-cat && npm install && npm test
meow plugin add . --root /path/to/house     # 目录 / .tgz / npm 包名都吃
```

`meow plugin add` 会先把权限清单摊开让你确认，装完顺带刷新 `plugins.lock.json`；
装依赖时**不执行插件的安装脚本**。完整流程与边界见
[docs/plugin-guide.md](docs/plugin-guide.md)。

## 部署：插件挂到卷上

插件是「可以改的东西」，不该焊进镜像。三个环境变量把它拆开：

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `MEOW_ROOT` | 房根（`config/` `data/` `web/` 都相对它） | `process.cwd()` |
| `MEOW_PLUGINS_DIR` | **外挂**插件根（第三方插件住这里，通常在挂载卷上）；内置插件仍从镜像的 `plugins/builtin` 读 | 不设 = 只有内置根 |
| `MEOW_LOCK_FILE` | 外挂根的指纹清单；不设就先用卷根那份，再退回卷内 `plugins.lock.json`（**不会**退到房根那份——那是内置的锁） | 见左 |

> 两个根**同 id 一律拒绝启动**（报错会指出两条路径）：第三方包不能悄悄顶掉内置猫。
> 想覆盖同名插件请改 id 或加 `@scope` 前缀。控制台新建的动作/猫写进外挂根（有外挂时）。

`docker compose` 的编排除了 `config/` `data/` `runtime/`，还把**只读的 `research/`** 挂进容器：
投资猫的公开快照（`research/invest-cat/output/public/`）不进仓库也不进镜像，缺这一卷时
餐厅电视的 `/api/invest/*` 会 503、投资猫的日更动作会因 `ENOENT` 失败。

改一个插件的文案，**不需要重建镜像**：

```bash
npm run roster          # 重新派生 web/roster.json + web/roster.js（首页名册）
npm run lock            # 重算指纹清单（不重算的话下次启动会拒绝：产物与 lock 不一致）
```

运行中的实例还会被 chokidar 自动重载（名册与动作库），所以文案改完刷新页面即可看到；
`npm run lock` 是为了**下次重启**能过指纹校验——「改插件」和「锁指纹」必须成对做。

体检一座现有小屋：

```bash
meow doctor --root /path/to/house --data
```

## 名册：`web/roster.json` 是生成物

3D 首页访客零 `/api` 请求是硬规则，所以名册不能运行时拉。它由 `npm run roster` 从
插件目录下各 `agent.md` + `plugin.json` 派生：

- 机器知道的（id / 名字 / 职业 / 品种 / 主色 / 立绘 / 动作 / 排班）→ 自动派生；
- **猫自己知道的**（站在哪个房间、怎么打招呼、怎么介绍自己）→ 插件 `plugin.json` 的
  `copy`，立绘用插件目录里的 `portrait.webp`（派生时复制进 `web/assets/portraits/`）；
- **房主的偏好**（想让它住厨房、想换句招呼语）→ `web/cat-copy.js`，可选、逐字段覆盖。

改完插件或台词记得重跑，`npm run roster:check`（已进 `npm run check`）会拦住忘了跑的情况。

## 提交前自查

```bash
npm run check        # boundary + typecheck + 清单/指纹/名册三份 --check
npx vitest run
npm run build:server
```

另有两个发布前验收动作（不进 CI）：

```bash
npm run verify:home    # 无头 Chrome 打开首页，断言零 /api 请求且六只猫来自名册
npm run pack:verify    # 把四个包真 pack 一遍、装进干净目录再 import 一遍
```

边界门禁是**红线**：`config/`、`data/`、`research/`、`.env` 只要出现在待提交列表里，
CI 立刻变红。门禁自己的自测用 `npm run boundary:selftest`。

## 发布

四个包同步发版（`@meow-house/sdk` / `core` / `testkit` / `cli`）：

首版按 0.2.0 发（registry 上还没有这个版本）。四个包有 `publishConfig.access: public`
与 `repository.url`，所以不用再加 `--access public`；将来配好 trusted publishing 之后，
CI 里也不要设 `NPM_TOKEN`（classic token 已吊销，走 OIDC）。

**首版必须人工发一次**（Trusted Publisher 只能配在已存在的包上）：

```bash
npm run check
npm run build:server
npm run pack:verify                        # 这步不过就别发
npm login                                  # 账号已开 2FA，发布时会再验一次
npm publish --workspace @meow-house/sdk    # 顺序：sdk → testkit → core → cli
npm publish --workspace @meow-house/testkit
npm publish --workspace @meow-house/core
npm publish --workspace @meow-house/cli
```

后续常规发版才用 `npm version <新版本> --workspaces --include-workspace-root` 统一升版本
（CI 里用 tag `v*` 触发发布）。注意 **v1 的弃用窗口钉在 0.3.0**：升到 0.3.0 那条测试会要求
把 v1 从 `SUPPORTED_PLUGIN_API_VERSIONS` 里删掉——升级和弃用要一起做。

插件协议版本（`apiVersion`）与包版本是两件事：前者只在契约变化时升，
升版必须给弃用窗口。

## 许可与参与

- 代码：[Apache-2.0](LICENSE)，第三方声明见 [NOTICE](NOTICE)，
  素材许可原文在 `web/assets/licenses/`。
- **商标不入许可**：`meow-house` 名称、猫咪立绘与 logo 由项目方保留。
- 贡献方式与门禁：[CONTRIBUTING.md](CONTRIBUTING.md)（DCO，`git commit -s`）。
- 安全问题：[SECURITY.md](SECURITY.md)（先读威胁模型）。
- 变更记录：[CHANGELOG.md](CHANGELOG.md)。
