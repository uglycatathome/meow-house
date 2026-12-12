# @meow-house/core

meow-house 的内核：**调度、数据、投递、AI 网关、权限、日志、SSE、静态站**。
它不依赖任何具体插件；猫、动作、面板、投递器都按插件协议插进来，拔掉不影响别人。

## 安装

```bash
npm install @meow-house/core
```

## 起一座小屋

```ts
import { createHouse } from '@meow-house/core';

const secret = process.env.MEOW_SECRET;
if (!secret) throw new Error('先设置 MEOW_SECRET（配置里 *_enc 的主密钥）');

// 房根默认取 MEOW_ROOT，没有就用 cwd；下面应有 config/ data/ plugins/ web/
const house = await createHouse({ secret, logger: true });

await house.app.listen({ port: 3999, host: '0.0.0.0' });
```

启动时会：

1. 扫描内置与外挂两个插件根，按 `plugin.json` 建注册表；
2. 校验 `plugins.lock.json` 与磁盘一致（不一致直接拒绝启动，避免「装了一半」）；
3. 装载 `config/*.md`（七份，缺哪份哪块功能不工作）；
4. 挂上 `/api/*`（控制台）、`/api/internal/*`（插件调用，一次性 token）与 3D 首页静态站。

## 内置的六件事

| 能力 | 入口 |
| --- | --- |
| 定时 | `cron/scheduler.ts`（croner + 时区） |
| 存取 | `data/service.ts`（带 front matter 的 markdown） |
| 投递 | `delivery/outbox.ts` + `senders.ts` + `pluginDeliverer.ts` |
| 调模型 | `ai/gateway.ts`（失败重试与用量记账） |
| 验权限 | `permissions/capabilities.ts`（权限判定只有这一份） |
| 记账 / 日志 | `logs/*`、`agents/quota.ts`（timeout、tokens、outputBytes、memory） |

插件的代码在**独立子进程**里跑：只有按清单裁剪过的一次性 token，联网要声明 `net:`，
读密钥要声明 `secret:`。这些闸门都在内核这边，插件绕不过去。

## 部署

房根与镜像分离：插件目录用 `MEOW_PLUGINS_DIR` 指到卷上，锁文件用 `MEOW_LOCK_FILE`。
名册（`web/roster.json`）在部署时生成，访客打开 3D 首页是**零 `/api` 请求**。

细节见仓库的 `docs/DEPLOY.md` 与 `docs/plugin-guide.md`。

## 许可

Apache-2.0。
