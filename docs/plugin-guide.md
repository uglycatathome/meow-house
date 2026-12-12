# 插件开发指南

> 面向第三方作者。内核侧的实现细节在 `docs/DEV-PLAN.md` 与源码注释里，这份只写
> **你要做什么、做完怎么验、哪些事情目前做不到**。

meow-house 的内核只做六件事：定时、存取、投递、调模型、记账、验权限。
猫和它们的技能都是插件——谁写的都行，插上就用，拔了不影响别人。

---

## 0. 三分钟上手

```bash
npx @meow-house/cli new hello-cat     # 生成一个动作插件
cd hello-cat
npm install
npm test                              # 只测纯函数，不需要内核
```

生成物长这样：

```
hello-cat/
├─ plugin.json     身份与授权：id / kind / version / 权限（安装时给用户看的就是它）
├─ action.md       运行行为：房间 / 参数 / io / ai / 入口脚本
├─ main.ts         默认导出的函数 = 这一步的执行体
├─ fixtures/       契约测试用的输入与期望输出
└─ README.md
```

把它装进一座小屋，或者装进一台跑着内核的机器：

```bash
meow plugin add ./hello-cat --root /path/to/house     # 目录、.tgz、npm 包名都吃
meow plugin list --root /path/to/house                # 看装了哪些、和 lock 一致吗
meow plugin remove hello-cat --root /path/to/house
```

---

## 1. 先选 kind

| kind | 是什么 | 现在的状态 |
| --- | --- | --- |
| `action` | 一步处理：抓取、去噪、分类、归档、入队…… | 支持 |
| `agent` | 一只猫：班次 + 若干 action + 自己的 io | 支持 |
| `panel` | 3D 小屋里的家具面板（iframe 沙箱） | 支持（最小实现，见 §3.1） |
| `deliverer` | 投递渠道（邮件、webhook…） | 支持（见 §3.2） |

**先写 action。** 绝大多数「我想让小屋做某件事」都是一个动作，而动作能独立测试、
能和别人的动作串成链、坏了只影响自己那一步。只有当你需要「按时醒来」时才需要 `agent`。

---

## 2. `plugin.json`：清单

```json
{
  "id": "rss-fetch",
  "kind": "action",
  "apiVersion": 2,
  "version": "0.1.0",
  "name": "抓取 RSS",
  "description": "按来源配置抓取、抽条、去重",
  "entry": "main.ts",
  "permissions": ["net:https://", "data:write:news-raw"]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | ✔ | kebab-case，包内唯一，也是 lock 里的键 |
| `kind` | ✔ | `action` / `agent` / `panel` / `deliverer` |
| `apiVersion` | ✔ | 当前是 `2`；`1` 仍接受（弃用窗口），但拿不到 v2 的能力 |
| `version` | ✔ | 你的插件版本，semver |
| `name` | ✔ | 展示名，中文没问题 |
| `description` | | 一句话 |
| `entry` | action/agent/deliverer 必填 | 入口文件（相对路径）。**内核只认这个文件**，别指望它猜 `index.js` |
| `permissions` | ✔ | 能力清单，见下 |
| `breed` | agent 必填 | 品种 slug，全屋唯一键 |
| `cron` | | 可选。**触发器以 `agent.md` 的 `triggers` 为准**，这里只给单班次插件方便 |

清单校验用的是 `@meow-house/sdk` 的 `validateManifest`，内核调的是同一个函数：
**你本地通过 = 内核也通过**。

> 内置插件（`plugins/builtin/`）的 `plugin.json` 由 `action.md` / `agent.md` **派生**，
> 不许手写。你写第三方插件时反过来——清单是手写的，`action.md` 只负责运行行为。

---

## 3. `action.md` / `agent.md`：运行行为

动作（`schema: 1`）：

```yaml
---
schema: 1
id: hello
name: 问候
room: living-room          # living-room / kitchen / news-house / data-house / training-house / config-house
params: []                 # 手动触发时给用户填的表单
io: { read: [], write: [] }  # 读写哪些频道；这里写 whatever 就申请什么权限
ai: null                   # 这一步要不要模型（{temperature, model, maxTokens}）
onError: stop              # stop：这一步失败就停整条链；continue：后面的照跑
script: main.ts            # 入口（= 清单里的 entry）
prompt: null               # 纯提示词动作在这里指一个 .md，与 script 至少有一个
---
```

`io` 是数据权限的**源头**：`write: [digest]` 就是 `data:write:digest`，
支持 `news-*` 这种通配。只有 `{{channelPrefix}}-invest` 这类模板会原样保留到清单里
（安装时给用户看「它会写那一族频道」，运行时按参数展开再判）。

猫（`schema: 3`）多出：`cat`（name / role / breed / palette.coat+accent）、`triggers`
（cron / event / manual，至少一条）、`limits`（timeoutSec / retries / maxConcurrent /
misfire / maxTokens / maxOutputBytes / maxMemoryBytes）、`ai`（provider / model）、
`actions`（引用哪些动作，至少一条）。

---

### 写一只猫（自包含）

`agent` 比动作多两样东西：班次（`triggers`）和**它自己的自我介绍**。
后者是 v2 新增的：房间、招呼语、介绍放在 `plugin.json` 的 `copy` 里，
立绘放成插件目录下的 `portrait.webp`——装到任何一座小屋都带着，不用房主改宿主的文件。

```json
{
  "id": "calico-cat",
  "kind": "agent",
  "apiVersion": 2,
  "version": "0.1.0",
  "name": "三花",
  "breed": "calico",
  "entry": "agent.md",
  "permissions": ["data:read:news-feed"],
  "copy": {
    "room": "K",
    "greeting": "锅还热着，先说事。",
    "intro": "我是厨房里的那只。每天 07:00 把昨天的新闻按类分好，早餐前放在餐桌上。"
  },
  "portrait": "portrait.webp"
}
```

| 字段 | 说明 |
| --- | --- |
| `copy.room` | 3D 房间代号：`L` 客厅 / `K` 厨房 / `D` 餐厅 / `B` 卧室 / `H` 门厅 / `S` 书房 / `G` 阳光房。写错会被清单校验拦下（否则猫会被放到不存在的位置上，且没有任何报错） |
| `copy.greeting` | 鼠标点上去时它说的第一句。**写清它此刻在干什么**，比「你好」有用 |
| `copy.intro` | 自我介绍：做什么、什么时候做、产出交到哪。只写「我是记者」不算数 |
| `portrait` | 只能是 `"portrait.webp"`（固定文件名：首页按扩展名取 MIME）。625×625 左右的方图最稳 |

三样都可以不写，缺省是：房间 `L`、一句「在忙」的通用招呼、介绍=职业。
**但首页上不说话的猫看起来像坏了**，所以仓库门禁（`roster:check`）缺台词会直接报错。

装好之后跑一次 `npm run roster`：它把 `portrait.webp` 复制到
`web/assets/portraits/<id>.webp`，再把名册写进 `web/roster.json` / `roster.js`。
访客零 `/api` 请求的硬规则不允许运行时去插件目录取图，所以这一步是必须的。

房主可以在 `web/cat-copy.js` 里覆盖任何一只猫（逐字段）：想让它住厨房、
想换一句招呼语，都不必改插件。

> 兼容：v1 的猫没有 `copy`，它的台词只能由房主写进 `web/cat-copy.js`；
> `meow plugin add` 装到这种插件会提示一句。
> **v1 的窗口是写死的**：0.2.x 接受（弃用提示），**0.3.0 起内核不再接受**。
> 迁移只动两处——`agent.md` 加 `copy` 块、清单的 `apiVersion` 改成 `2`，其余字段不用动。

### 写一块面板（kind: panel）

面板是**纯静态页**：内核不执行它的 JS，只把 `panel` 文件所在目录按
`/plugins/<id>/<version>/...` 托管出去，页面在 `sandbox="allow-scripts allow-forms"`
的 iframe 里跑。**不给 `allow-same-origin`**，所以它读不到 cookie、也摸不到本页 DOM。

```json
{
  "id": "coffee-panel",
  "kind": "panel",
  "apiVersion": 2,
  "version": "0.1.0",
  "name": "咖啡角",
  "panel": "dist/panel.html",
  "permissions": []
}
```

| 约束 | 说明 |
| --- | --- |
| `apiVersion` 必须是 2 | 面板能力随 v2 定稿；v1 会被清单校验直接拒掉 |
| `panel` | 包内相对路径：不能绝对路径、不能带 `..`、不能是点文件 |
| 静态根 | **`panel` 文件所在目录**（上例只托管 `dist/`），不是整个插件目录 |
| 换内容要升 `version` | URL 带版本、缓存 `immutable` 一年；不升版本浏览器会一直用旧面板 |

页面与宿主只通过 postMessage 说话（宿主只认带 `meow: 1` 的消息）：

```js
// 面板 → 宿主
parent.postMessage({ meow: 1, type: 'ready' }, '*');
parent.postMessage({ meow: 1, type: 'resize', height: 520 }, '*');
parent.postMessage({ meow: 1, type: 'fetch', id: 'r1', path: '/api/health' }, '*');

// 宿主 → 面板
// { meow: 1, type: 'host', apiVersion: 2, api: ['/api/health', ...] }
// { meow: 1, type: 'fetch', id: 'r1', ok: true, status: 200, body: { ... } }
```

- `fetch` **只允许 GET + 只读白名单**（`/api/health`、`/api/roster`、`/api/agents`、
  `/api/home/skills`、`/api/home/overview`、`/api/admin/logs`），由宿主带会话代取；
  写接口不开放。
- 面板**只对管理员打开**（入口在「技能书架」底部的「插件面板」）。装一块面板
  等于让它以你的会话读这些接口：只装你信得过的面板，别在面板里放密钥。
- 面板自己的 JS 仍可直接 `fetch` 第三方 API（`net:` 只管动作子进程，对面板不生效，
  只有浏览器沙箱与 CORS 约束它）。
- 最小实现不占独立的 3D 家具位置：面板从技能书架打开，后续再做「每个面板一件家具」。

### 写一个投递器（kind: deliverer）

投递器只回答一个问题：**这条消息发出去了吗**。内核把已经排好版的消息交给你，
你用配置项与 `ctx.secret()` 把它送到渠道；你的返回/抛错就是投递结果。

```json
{
  "id": "feishu-bot",
  "kind": "deliverer",
  "apiVersion": 2,
  "version": "0.1.0",
  "name": "飞书群机器人",
  "entry": "main.ts",
  "permissions": ["net:https://open.feishu.cn", "secret:feishu-webhook"],
  "deliverer": { "requiresTarget": false }
}
```

入口只有一个默认导出：

```ts
import { DeferredDeliveryError } from '@meow-house/sdk';

export default async function deliver(input, ctx) {
  const url = await ctx.secret('feishu-webhook');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ msg_type: 'text', content: { text: input.markdown } }),
  });
  // 429 / 额度用完：过一会儿自己会好，别让它烧重试次数
  if (response.status === 429) throw new DeferredDeliveryError('飞书限流，等下一班');
  if (!response.ok) throw new Error(`飞书回了 ${response.status}`);
}
```

| 你做的事 | 内核的理解 | 队列结果 |
| --- | --- | --- |
| 正常返回 | 发送成功 | 移进 `data/sent` |
| 抛普通 `Error` | 本次失败 | 留在队列、`attempts + 1`，最多 3 次 |
| 抛 `DeferredDeliveryError` | 渠道暂时不可用 | 留在队列、**`attempts` 不动**，等下一班 |

- `input = { title, markdown, target, options }`。`options` 来自配置里的非密钥字段；
  **密钥不要写进 options**（明文落盘），请用 `ctx.secret('<名字>')`，房主在
  控制台「插件密钥」页登记，审计里能看到读过哪一把。
- `deliverer.requiresTarget` 默认 `true`；写 `false` 表示收件人由渠道自己决定
  （固定群机器人），配置、测试发送与**订阅表单**都不再要求地址。
- 投递器在**独立子进程**里跑：声明 `net:` 才能出网（§9 的边界同样适用）；
  单次 30 秒、128MB，超时会被杀掉并记一次失败。
- 配置写在 `config/deliverers.md`（控制台「发送渠道」页也能编辑）：

  ```yaml
  - id: feishu
    type: plugin
    plugin: feishu-bot
    enabled: true
    options: { channel: ops }
  ```

## 4. 权限：装了会得到什么

| 声明 | 真正含义 | 在哪判 |
| --- | --- | --- |
| `data:read:<模式>` | 读这些频道的数据 | `DataService` |
| `data:write:<模式>` | 往这些频道写 | `DataService` |
| `ai:call` | 调模型（**花房主的钱**） | `AiService`，**发请求之前**就拒 |
| `secret:<名字>` | 读房主登记的**那一把**密钥 | 内部路由的 `assertSecret`，见下 |
| `net:<url 前缀>` | 出网（只拦 TCP，见 §9） | 子进程里的闸门 |
| `outbox:read` / `write` / `deliver` | 查队列 / 入队 / **真发出去** | `Outbox`，三档分开 |

几条容易踩的规则：

- **少写一项就真的做不到。** 越权调用会得到 403，并记一条 `internal.denied`。
- **`outbox:write` 不等于 `outbox:deliver`。** 能排队 ≠ 能替用户发信，这是故意的。
- **权限串写错会安装失败**（`meow plugin add` 会逐条解析）。写错的权限不会「忽略掉」，
  因为在安装时假装看不见，比装不上更糟。
- **清单里写的权限是给人看的**；运行时数据权限以 `action.md` 的 `io` 为准。

### 4.1 `secret:`：读房主给的一把钥匙

```json
"permissions": ["secret:push-key", "net:https://push.example.com"]
```

```ts
const token = await ctx.secret('push-key');   // 明文；读不到就抛错，不会给你空串
```

**读的是哪个本子。** `config/secrets.md`——房主在控制台「插件密钥」页登记的名字。
它和 `providers.md` 的 `api_key`、`deliverers.md` 的密码**不是一回事**，后者只在内核里用：

| 凭据 | 内核用它做什么 | 你该用的途径 |
| --- | --- | --- |
| provider 的 `api_key` | 替猫花钱调模型 | `ai:call`（配额、账本、预算闸都在中间） |
| 投递器的口令 / sendkey | 把队列里的信真送出去 | `outbox:deliver`（走队列，留记录） |
| `config/secrets.md` 里的命名密钥 | **只给插件看** | `ctx.secret('<名字>')` |

分开的理由很实：给了你 provider key，你就能绕开配额与账本直接打模型；给了你 SMTP 口令，
你就能绕开队列直接发信。这两条中间层是房主愿意装第三方插件的前提，不能因为「方便」拆掉。

**三条硬规则：**

- **只认精确名字，没有 `secret:*`。** 名字是小写字母数字加 `.` `_` `-`（`SECRET_NAME_PATTERN`）。
  写成 `secret:*` 或带大写/空格会在安装时报「读不懂的权限」——那不是严格癖，
  是这三种写法运行时永远匹配不上，装了也读不到。
- **403 与 404 的含义不同。** 403 = 你清单里没声明这个名字（**改你的插件**）；
  404 = 房主还没登记这个名字（**去找房主**，别改代码）。
- **读到了就只在你这个进程里。** 内核不把密钥写进任何日志，同一班读同一把也只记一条
  `secret.read`（名字，不含内容）。但**你把它打进 `console.log` 就是你的责任**——
  标准输出会进运行记录，而记录是要落盘的。


---

## 5. 编写动作：`ctx`

动作的默认导出就是执行体，`ctx` 是你唯一能碰到宿主的地方：

```ts
import { ctx } from '@meow-house/sdk';

export default async function step() {
  const input = ctx.input as { items?: unknown[] } | null;   // 上一步的输出
  await ctx.log(`收到 ${input?.items?.length ?? 0} 条`);
  const records = await ctx.readData({ channel: 'news-raw', limit: 20 });
  await ctx.writeData({ zone: 'channels', channel: 'digest', body: '…', tags: ['daily'] });
  return { count: records.length };                          // 成为下一步的 input
}
```

| 分组 | 方法 |
| --- | --- |
| 运行信息 | `ctx.agentId` `ctx.runId` `ctx.trigger` `ctx.chain` `ctx.depth` `ctx.action` `ctx.params` `ctx.input` `ctx.authorizedTargets` |
| 数据 | `readData` `writeData` |
| 日志与状态 | `log` `setState`（3D 小屋里的动作）`logs.query` `logs.summary` |
| 模型 | `callAI` `prompt`（纯提示词动作由 SDK 代调）`getSources` |
| 密钥 | `secret`（清单里要先声明 `secret:<名字>`，见 §4.1） |
| 收件箱 | `subscriptions` `sentDigests` `outbox.enqueue` `enqueueOrReplace` `pending` `get` `deliver` |
| 记忆 | `memory.read` / `memory.write` |
| 协作 | `agents.list` / `inspect` / `fix` / `proposeChange`、`actions.list` / `source` / `proposeChange` |

**约定与怪癖（都是有意保留的）：**

- `ctx.input` 是上一步的输出，**不会随你调用而变化**；
- `writeData` 的 `zone` 只有 `inbox` 与 `channels`；
- `outbox.get()` 对「不存在」返回 `null`，不抛错；
- `ctx` 只能在运行器里用。直接 `import` 你的 `main.ts` 当普通模块调会得到
  「没有运行绑定」——宁可报错，也不要让动作在拿不到宿主时跑出错误结果。
  所以**把能算的算成纯函数**，`ctx` 调用留在默认导出里，测试就好写得多。

---

## 6. 跑起来是什么样（会影响你的写法）

- **每个动作一个独立子进程**，串行执行；上一个退出才起下一个。
- 动作源码会被 esbuild 打成单文件：你可以 `import` `node:` 内置模块、`@meow-house/sdk`、
  自己文件里的相对模块，以及**你自己装的依赖**（打包时会从插件目录往上找 `node_modules`）。
- **环境变量是白名单**：`MEOW_SECRET` 这类东西不会出现在你的进程里。
- 子进程的 `cwd` 是房根，不是插件目录——按相对路径读文件会读到小屋的根上。
- **超时会真杀**（`SIGKILL`），**内存超限也真杀**；量的是你这个进程的 RSS 峰值，
  不是整座小屋的。
- `console.log` 与 `process.stdout.write` 都会进运行记录的「标准输出」，摘要取最后一行。

---

## 7. 测试

```bash
npm test
```

写测试时按这个顺序，成本从低到高：

1. **纯函数**：把判断逻辑抽出来，直接断言。这一步能覆盖 80%。
2. **假宿主**：`@meow-house/testkit` 的 `createFakeHost({ permissions })` 在内存里重放
   内核的**内部接口**（`/data`、`/ai`、`/secret/:name`、`/outbox`…），路径与返回体
   与真内核一致——**声明什么就只能做什么**，越权会出现在 `denials` 里。
   把它套在运行绑定上，你的动作默认导出就能照常跑：

   ```ts
   import action from '../main.js';
   import { createFakeHost } from '@meow-house/testkit';

   const host = createFakeHost({
     permissions: ['data:read:news-*', 'data:write:digest', 'ai:call'],
     records: [{ channel: 'news-1', body: '一篇新闻' }],
   });
   const output = await host.run(() => action(), { input: { since: '2026-12-01' } });

   expect(host.writes[0].channel).toBe('digest');
   expect(host.denials).toEqual([]);
   ```

   `ctx.secret('…')` 要配 `secrets: { 'push-key': '…' }`，并且清单里有
   `secret:push-key`——否则会像真内核一样先回 403。协作类接口（`/agents`、`/changes`、
   动作源码）假宿主故意没实现，要测那类逻辑请用真实 `createHouse()` + `app.inject()`。
3. **契约检查**：`checkContract(manifest, files)` 检查清单是否合规、`entry` 是否声明、
   `fixtures/*/input.json` 是否都有配对的 `expected.json`。
   注意它**只查配对存在，不执行对比**——真正的输入输出对比要在你自己的测试里做。
4. **整屋联调**：`npm run dev` 起内核，手动触发。

`fixtures/` 的约定：

```
fixtures/
├─ basic/input.json      上一步的输出
└─ basic/expected.json   你期望的返回值（人或 CI 用来对照）
```

---

## 8. 安装、指纹与卷

内核扫**两个根**，别混着装：

| 根 | 住哪儿 | 指纹 | 谁写它 |
| --- | --- | --- | --- |
| 内置 | 镜像里的 `<房根>/plugins/builtin`（官方那 18 动作 + 6 猫） | `<房根>/plugins.lock.json` | 仓库（`npm run lock`） |
| 外挂 | 卷上（`MEOW_PLUGINS_DIR`，没设就没有这个根） | `MEOW_LOCK_FILE`，默认卷上 `plugins.lock.json` | `meow plugin add` |

- **`meow plugin add` 装到外挂根**（配了 `MEOW_PLUGINS_DIR` 时），内置根留给镜像；
  没配就还是原来的单根，装到 `plugins/builtin`。
- **两个根同 id = 拒绝启动**，报错会指出两条路径。第三方包不能顶掉内置猫：
  首页上还是同名猫、行为换了个人写的，这是最难查的一类意外。要覆盖就改 id 或加 `@scope`。
- 指纹表是唯一真相：启动时发现「产物被改 / 冒出未登记插件」**拒绝启动**；
  「lock 里有、目录里没有」只记警告（卸载是合法动作）。
- 手工改过插件目录之后，要么重跑 `meow plugin add`（外挂）／`npm run lock`（内置），
  要么下次启动被拦——这是设计如此。
- **`npm run roster` 在部署时会两个根都收**（第三方猫也能上首页），
  `npm run roster:check` 只认仓库里那份——门禁不能被机器的环境变量换目标。
- **`meow plugin add` 不执行插件的 `postinstall`**（用 `npm install --ignore-scripts` 装依赖）。
  装一个插件不该顺带跑别人的任意代码。

---

## 9. 目前做不到的事（别当成已经有）

1. **`net:` 只拦 TCP。** `fetch` 与 `net.Socket#connect` 两条通道都包住了，
   但 `node:dgram`（UDP）、DNS 查询与子进程没有再包。
2. **插件能直接读写文件系统。** 子进程里 `import 'node:fs'` 是通的：`data:`/`io` 是
   「走 ctx 的插件」的闸门，不是沙箱。同理 `node:child_process` 也能起进程。
   真要收紧得靠容器 + 挂载卷 + seccomp，不在代码这一层。
3. **给了你密钥，就管不住你拿它做什么。** `secret:` 只保证「没声明的名字读不到」，
   读到的明文到你进程里之后，你可以拿它调接口、也可以转手发给别人。所以房主该只给
   最小的一把（一把推送 token，而不是整套账号的口令）。
4. **v1 到 0.3.0 就结束了**：弃用窗口不是「将来会」——0.2.x 还接受（安装时提示一句），
   0.3.0 起内核直接拒绝。v1 的猫在那之前还需要房主写台词进 `web/cat-copy.js`；
   v2 的猫自带，装到哪座小屋都带着（见 §3 的「写一只猫」）。
5. **没有签名**：装的是谁写的、有没有被换过，只靠 npm 的 integrity 与你自己的判断。
   官方插件发布带 provenance，第三方请自行核对来源。
6. **一个扫描根的日子结束了，但两边各写一半也不行**：内置插件住在镜像里，
   部署时通常**只读**——控制台/医生猫只能改外挂插件；要改官方插件请在仓库里改并重跑
   `npm run lock`（或做成 `@scope/id` 的外挂插件，但那需要不同 id）。
7. **面板的接口白名单是固定的**：现在只有 5 个只读前缀，按插件声明扩白名单还没做。
   面板要写操作、要订阅 `/api/stream`，都得等协议加字段——别自己去改
   `web/boards.js` 里的 `PANEL_API_PREFIXES`，那等于给所有已装面板开后门。

---

## 10. 发到 npm

- 包名：`meow-plugin-<name>`，或 `@你的scope/meow-plugin-<name>`（命名只是给人看的约定，
  内核靠清单识别）。
- `package.json` 里建议带 `"meow": { "apiVersion": 2, "kind": "action" }`，
  给工具与搜索用；**安装器目前只读 `plugin.json`**。
- `package.json` 的 `files` 必须包含 `plugin.json`、`action.md`、入口脚本；
  依赖照常写在 `dependencies` 里（安装时会装，但不跑安装脚本）。
- 发版前自查：

```bash
npm pack --dry-run        # 看包里到底有什么
meow plugin add ./x.tgz --root <一座测试用小屋> --yes
meow doctor --root <那座小屋>
```

---

## 11. 排障

| 现象 | 先看哪里 |
| --- | --- |
| 启动被拒：`X 的产物与 lock 不一致` | 改完插件没重算 lock（`meow plugin add` 或 `npm run lock`） |
| 启动被拒：`X 在插件目录里但不在 lock 里` | 手工塞了目录：重算 lock，或删掉它 |
| 动作 403 | 权限没声明够：核对 `action.md` 的 `io` 与 `plugin.json` 的 `permissions` |
| 动作被「峰值 RSS」杀掉 | 在 `agent.md` 的 `limits.maxMemoryBytes` 里给够，或分步处理 |
| 动作连不出去 | `net:` 前缀没匹配上（比较是**前缀**匹配，注意尾斜杠） |
| 首页看不到我的猫 | `npm run roster` 没跑；或插件是 v1、`web/cat-copy.js` 里也没写台词 |
| 猫被放到错的地方 / 干脆不出现 | `copy.room` 写错（必须是 L/K/D/B/H/S/G） |
| 立绘是空白 | 插件里的 `portrait.webp` 没复制过去：跑 `npm run roster` |
| 说不清哪坏了 | `meow doctor --root <房根> --data` |
