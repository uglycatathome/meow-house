# 贡献指南

先谢过。这个项目的主线只有一条：**内核保持小，能力放进插件**。
提交之前，请先确认你的改动属于哪一边。

## 环境

```bash
git clone https://github.com/uglycatathome/meow-house
cd meow-house
npm install
cp config-example/*.md config/      # 真实 config/ 永不进仓
npm run dev                          # http://127.0.0.1:3000
```

Node >= 22（`engines` 里写着）。Windows / macOS / Linux 都跑过。

## 提交前必须全绿

```bash
npm run check        # boundary + typecheck + 清单/指纹/名册三份 --check
npx vitest run
npm run build:server
```

改了插件定义或源码，还要按顺序补两条（否则 CI 与真启动都会红）：

```bash
npm run manifests    # 重生成 plugin.json（派生文件，不许手写）
npm run lock         # 重算 plugins.lock.json
```

改了 `agent.md` 或 `web/cat-copy.js`，再加 `npm run roster`。
机器只有 8GB 的同学请注意：跑测试时用
`npx vitest run --pool=forks --poolOptions.forks.maxForks=2 --poolOptions.forks.minForks=1`。

## 提交信息

- 中文，一句话说清**动机**，不要只写「改了什么」。
- 一个提交做一件事；格式化、重命名、行为改动别混在一起。
- 分支：`main` + `feat/*`，合进来之后删分支。

## 签名（DCO）

本项目用 **DCO**，不用 CLA。每个提交都要带：

```
Signed-off-by: 你的名字 <you@example.com>
```

`git commit -s` 会自动加。这条的法律含义是「我有权提交这份代码，并按本仓的
Apache-2.0 授权它」——不是形式主义。

## 加插件、加猫之前

- 插件先看 `docs/plugin-guide.md`；官方的内置插件同时是例子（`plugins/builtin/`）。
- **一个品种 = 一只猫**：`breed` 是 agent 的唯一键，重复会被加载器拒绝。
  新品种要同时定 slug、立绘、台词，别顺手加一个。
- 新品类（`panel` / `deliverer`）先开 issue 讨论，它们会动内核的路由与协议。

## 不要做的事

- 不提交 `config/`、`data/`、`.env`、`research/`。边界门禁会直接让 CI 变红，
  这不是「可以商量的规则」。
- 不把第三方素材直接塞进 `web/`：`NOTICE` 与 `web/assets/licenses/` 要对得上。
- 不用「偶发」解释测试失败。先留日志、再下结论。
