# meow-house

**A home for your AI agents.**

一座住着猫的小屋：每只猫是一个 agent，按自己的时刻表醒来，抓取、筛选、写稿、投递，
最后把成果摆在你家门口。内核只做六件事——定时、存取、投递、调模型、记账、验权限；
猫和它们的技能都是插件，谁写的都行，插上就用，拔了不影响别人。

> 状态：**P4（进程化）完成，P5（插件外挂 + 名册静态化）完成**。每个动作跑在独立子进程里，
> `net:` 与 `memory` 都是真闸门；插件目录可以挂到卷上，3D 首页的名册由插件派生、
> 访客仍然零 `/api` 请求。插件协议 `apiVersion: 1`：18 个动作与 6 只猫住在 `plugins/builtin/`，
> 清单由定义文件派生，`plugins.lock.json` 锁指纹，`web/roster.json` 由 `npm run roster` 生成
> （详见 `plugins/README.md` 与 `docs/DEV-PLAN.md`）。

## 仓库结构

```
packages/core      内核宿主（Fastify）：只读接口 + 静态站 + 动作子进程执行器
packages/sdk       插件唯一编程面：清单类型、权限、宿主客户端
packages/testkit   假宿主、契约测试
packages/cli       meow 命令行
plugins/builtin    官方插件（与第三方同协议）：18 个动作 + 6 只猫，平铺，靠清单 kind 区分
plugins.lock.json  内置插件指纹表（产物被改则拒绝启动；缺插件则报错继续）
web/               3D 门面（名册 roster.json / roster.js 是生成物，见下）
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

## 部署：插件挂到卷上

插件是「可以改的东西」，不该焊进镜像。三个环境变量把它拆开：

| 变量 | 作用 | 默认 |
| --- | --- | --- |
| `MEOW_ROOT` | 房根（`config/` `data/` `web/` 都相对它） | `process.cwd()` |
| `MEOW_PLUGINS_DIR` | 插件目录；容器里通常指到挂载卷（如 `/plugins`） | `<房根>/plugins/builtin` |
| `MEOW_LOCK_FILE` | 指纹清单；不设就用「插件目录旁边那份」，再退回房根的 `plugins.lock.json` | 见左 |

改一个插件的文案，**不需要重建镜像**：

```bash
# 插件目录在卷上，改名/改提示词之后
npm run roster          # 重新派生 web/roster.json + web/roster.js（首页名册）
npm run lock            # 重算指纹清单（不重算的话下次启动会拒绝：产物与 lock 不一致）
```

运行中的实例还会被 chokidar 自动重载（名册与动作库），所以文案改完刷新页面即可看到；
`npm run lock` 是为了**下次重启**能过指纹校验——「改插件」和「锁指纹」必须成对做。

## 名册：`web/roster.json` 是生成物

3D 首页访客零 `/api` 请求是硬规则，所以名册不能运行时拉。它由 `npm run roster` 从
`plugins/builtin` 下各 `agent.md` + `plugin.json` 派生：

- 机器知道的（id / 名字 / 职业 / 品种 / 主色 / 立绘 / 动作 / 排班）→ 自动派生；
- 只有人知道的（站在哪个房间、怎么打招呼、怎么介绍自己）→ `web/cat-copy.js`。

改完插件或台词记得重跑，`npm run roster:check`（已进 `npm run check`）会拦住忘了跑的情况。

## 提交前自查

```bash
npm run boundary          # 私有路径 / 敏感串 / 可见性
npm run typecheck
npm run manifests:check   # plugin.json 是否与定义文件同步
npm run lock:check        # 插件指纹是否与 plugins.lock.json 一致
npm run roster:check      # web/roster.{json,js} 是否与插件定义一致
```

另有一个发布前验收动作（需要本机有 Chrome，不进 CI）：

```bash
npm run verify:home       # 无头 Chrome 打开首页，断言零 /api 请求且六只猫来自名册
```

边界门禁是**红线**：`config/`、`data/`、`research/`、`.env`、`docs/HANDOFF.md` 只要出现在
待提交列表里，CI 立刻变红。门禁自己的自测用 `npm run boundary:selftest`。

## 许可

- 代码：[Apache-2.0](LICENSE)，第三方声明见 [NOTICE](NOTICE)。
- 贡献：DCO（`Signed-off-by`），不引入 CLA。
- **商标不入许可**：`meow-house` 名称、猫咪立绘与 logo 由项目方保留。
