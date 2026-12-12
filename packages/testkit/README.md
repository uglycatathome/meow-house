# @meow-house/testkit

插件**开发期**工具：假宿主、契约检查。它让你不起内核也能测动作，
而且测出来的行为与真内核一致——假宿主重放的是 `/api/internal/*` 那套路径。

## 安装

```bash
npm install --save-dev @meow-house/testkit
```

## 用假宿主跑一个动作

```ts
import { createFakeHost } from '@meow-house/testkit';
import action from '../main.js';

const host = createFakeHost({
  // 清单里声明什么，这里就写什么；不写 = 没有权限（与内核一致）
  permissions: ['data:read:news-*', 'data:write:digest', 'ai:call'],
  records: [{ channel: 'news-1', body: '一篇新闻' }],
});

const output = await host.run(() => action(), { input: { since: '2026-12-01' } });

expect(host.writes[0].channel).toBe('digest');
expect(host.denials).toEqual([]);
```

`host.run(fn, options)` 会装上运行绑定，所以插件里 `import { ctx }` 照常可用。
`options` 可以给 `input` / `action` / `agentId` / `trigger` / `authorizedTargets` 等。

## 预置与断言

| 预置（`createFakeHost` 参数） | 断言（`host.*`） |
| --- | --- |
| `records` / `batches` / `sources` / `subscriptions` | `records` / `batches` / `deliveries` |
| `secrets`（配合 `secret:<名字>` 权限） | `secretsRead`（只记名字，不记明文） |
| `prompt` / `memories` / `ai` | `logs` / `memories` / `states` |
| `permissions` | `denials`（每次越权一条） |

## 契约检查

```ts
import { checkContract } from '@meow-house/testkit';

const report = checkContract(manifest, files);
expect(report.ok).toBe(true);
expect(report.issues).toEqual([]);
```

## 边界

假宿主覆盖的是数据、模型、密钥、投递队列这类**进程内**接口；
协作类（`/agents`、`/changes`、动作源码、自动修复）故意没实现——那类逻辑要真的
读写插件目录，请用 `@meow-house/core` 的 `createHouse()` + `app.inject()` 测。
它也不替代「真子进程」验证：esbuild 打包、net 闸门、配额要在整屋联调里才看得到。

## 许可

Apache-2.0。
