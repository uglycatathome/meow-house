# @meow-house/sdk

meow-house 插件的**唯一编程面**：清单校验、动作运行上下文（`ctx`）、投递器契约、宿主调用类型。
插件只依赖这个包，不 import 内核内部——每条规则都在这里写死，内核与插件作者拿的是同一份。

## 安装

```bash
npm install @meow-house/sdk
```

## 一个动作插件

`plugin.json`（清单）：

```json
{
  "id": "rss-fetch",
  "kind": "action",
  "apiVersion": 2,
  "version": "0.1.0",
  "name": "抓 RSS",
  "entry": "main.ts",
  "permissions": ["data:write:news-1", "net:https://example.com"]
}
```

`main.ts`（默认导出就是动作本体，不需要参数）：

```ts
import { ctx } from '@meow-house/sdk';

export default async function fetchRss() {
  const response = await fetch('https://example.com/feed.xml');
  const xml = await response.text();
  await ctx.writeData({ zone: 'channels', channel: 'news-1', body: xml, dedupe_key: xml.slice(0, 64) });
  await ctx.log('抓完了');
}
```

`ctx` 提供：`input` / `action` / `trigger`、`readData` / `writeData`、`callAI` /
`runPromptAction`、`prompt`、`secret`、`log` / `setState`、`outbox`、`subscriptions`、
`sentDigests`、`getSources`、`agents` / `changes`（协作类）。

## 其它扩展点

- `kind: 'deliverer'`：导出 `deliver(input, ctx)`，发送一条消息；用
  `DeferredDeliveryError` 表示「暂时发不出去」，队列会等下一班而不烧重试次数。
- `kind: 'panel'`：声明 `panel: "dist/panel.html"`，宿主按版本号托管，在 iframe 沙箱里跑。

## 清单规则

- `apiVersion` 当前为 `2`；v1 仍接受，**0.3.0 起拒绝**（见 `PLUGIN_API_DEPRECATIONS`）。
- `entry` / `panel` 必须是插件目录内的相对路径：绝对路径、盘符、`..`、点文件都会被拒。
- `permissions` 用安装时展示给房主的同一套语法：`data:read:news-*`、`data:write:digest`、
  `ai:call`、`net:https://api.example.com`、`secret:push-key`、`outbox:*`。

完整说明见仓库的 `docs/plugin-guide.md`。

## 许可

Apache-2.0。
