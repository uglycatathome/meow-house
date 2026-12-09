# web/ — 3D 小屋站点（站点根路径 /）

这是 `mimi-house` 的门面页面：进屋子、看猫、点家具。React 控制台在 `/admin`，
两套界面共用同一个 Fastify 服务与 Cookie 会话。

## 来源与本地改动

从独立设计仓库 `../frontend/design-demos/` 同步，运行期只取这几样：

| 来源 | 落地 | 说明 |
| --- | --- | --- |
| `home-demo.html` | `web/index.html` | **原样拷贝，零改动** |
| `home-logic.js` | `web/home-logic.js` | 户型、寻路、避让的纯逻辑 |
| `assets/`、`vendor/` | 同名目录 | Three.js 与模型贴图，约 69MB |

`assets-src/`、截图和审计脚本属于设计仓库的过程产物，不进这里。

### 站点自己的文件（同步不会覆盖）

| 文件 | 作用 |
| --- | --- |
| `web/home-ext.js` | **接入点实现**：页面 import 的可选扩展，用 `/api/stream` 的真实数据接管场景（增删猫、落房间、定住动作），并在 dock 里插入「订阅 / 状态 / 控制台」 |
| `web/live.js` | SSE 编排：`probe()`（会话探测）/ `connect()`（连接、退避、可见性）/ `stop()` |
| `web/live-map.js` + `.d.ts` | 纯映射：状态→动画、房间→场景码、对话文案 |

`index.html` 里唯一与站点相关的只有 `frontend` 自带的那行 `import('./home-ext.js')`——
**同步时连这行都不用补**，改完全部补丁已回灌到 `mimi-house-frontend`（提交 `c364bac`）。

### 页面为宿主提供了什么（契约）

`frontend/docs/home-ext-api.md`。要点：

- `window.__home = { cats, createCat, removeCat, setCatAction, setCatPath, freePointInRoom, roomOf, logicCtx }`
- cat 上有两个给外部用的字段：`portrait`（对话立绘文件名）、`hold`（到位后定住播的动画）
- `home-ext.js` 缺失只 warn，页面继续跑演示剧本

## 访客零请求

`../frontend/docs/CONTEXT.md` §3 的设计前提：游客 API 请求数为 0，HTML 才能被 CDN 整页缓存，
服务端成本只随登录用户数增长。所以请求全部由用户动作触发，**页面上没有任何自动探测**：

| 入口 | 行为 |
| --- | --- |
| 页面加载 | 只跑本地演示剧本（4 只演示猫），不建连接、不调 `/api` |
| 点 `订阅` | `probe()` → 一次 `/api/auth/me`（结果缓存，重复点不重发）；已登录 `connect()`，未登录跳登录页 |
| 带 `?live=1` 回来 | 直接 `connect()`，不再探测，`history.replaceState` 抹掉参数 |

`connect()` 负责连接管理：`visibilitychange` 隐藏即 `close()`、回前台立即重连；
`error` 按 1s/2s/4s… 上限 30s 指数退避；从没连通过（会话失效/401）退避 5 次后回到「演示模式」
并把 `订阅` 放出来，连通过再断则一直按 30s 重试。

回归用例在 `tests/web/liveClient.test.ts`（含「初始化不发请求」的源码断言），
端到端用 CDP 的 `Network.requestWillBeSent` 验：游客首屏 `/api` 请求数必须为 0。

## 同步步骤

```bash
SRC=../frontend/design-demos
cp "$SRC/home-demo.html" web/index.html
cp "$SRC/home-logic.js" web/
cp -r "$SRC/assets" "$SRC/vendor" web/
```

然后：

1. `npx vitest run tests/web` 确认映射、资源完整，且 `index.html` 与源文件一致；
2. 打开 `http://127.0.0.1:3100/` 确认首屏出图、游客状态显示「演示模式」、`/api` 零请求；
3. 点「订阅」登录后确认状态变成「N 只猫在线」，猫的动作跟着后端 `CatState` 变。

> 同步前若 `frontend` 有更新，先看它的 `docs/home-ext-api.md` 有没有变——契约变了要同步改
> `web/home-ext.js`。
