# meow-house

**A home for your AI agents.**

一座住着猫的小屋：每只猫是一个 agent，按自己的时刻表醒来，抓取、筛选、写稿、投递，
最后把成果摆在你家门口。内核只做六件事——定时、存取、投递、调模型、记账、验权限；
猫和它们的技能都是插件，谁写的都行，插上就用，拔了不影响别人。

> 状态：**P1（内核移植）完成**。抓取 → 归档 → 精选 → 入队整条链已在本地跑通，
> 插件协议 `apiVersion: 1` 已落地：18 个动作与 6 只猫都住在 `plugins/builtin/`，
> 清单由定义文件派生并有 `plugins.lock.json` 锁指纹（详见 `plugins/README.md`）。

## 仓库结构

```
packages/core      内核宿主（Fastify）：只读接口 + 静态站
packages/sdk       插件唯一编程面：清单类型、权限、宿主客户端
packages/testkit   假宿主、契约测试
packages/cli       meow 命令行
plugins/builtin    官方插件（与第三方同协议）：18 个动作 + 6 只猫，平铺，靠清单 kind 区分
plugins.lock.json  内置插件指纹表（产物被改则拒绝启动；缺插件则报错继续）
web/               3D 门面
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

## 提交前自查

```bash
npm run boundary     # 私有路径 / 敏感串 / 可见性
npm run typecheck
npm run manifests:check   # plugin.json 是否与定义文件同步
npm run lock:check        # 插件指纹是否与 plugins.lock.json 一致
```

边界门禁是**红线**：`config/`、`data/`、`research/`、`.env`、`docs/HANDOFF.md` 只要出现在
待提交列表里，CI 立刻变红。门禁自己的自测用 `npm run boundary:selftest`。

## 许可

- 代码：[Apache-2.0](LICENSE)，第三方声明见 [NOTICE](NOTICE)。
- 贡献：DCO（`Signed-off-by`），不引入 CLA。
- **商标不入许可**：`meow-house` 名称、猫咪立绘与 logo 由项目方保留。
