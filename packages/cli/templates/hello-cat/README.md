# {{title}}

一个 meow-house 动作插件（`kind: action`）。它读上一步的输出，写一句问候。

```
plugin.json   身份与授权声明（安装时给用户看的就是它）
action.md     运行行为：房间 / 参数 / io / ai / 脚本入口
main.ts       默认导出的函数就是这一步的执行体
fixtures/     给契约测试用的输入与期望输出
```

## 装进一座小屋

```bash
# 装到 <房根>/plugins/builtin（或 MEOW_PLUGINS_DIR 指的卷）
meow plugin add . --root /path/to/house

# 装完不需要手动重算指纹：命令会顺带刷新 plugins.lock.json
```

装的时候会先把权限清单打出来让你确认——这个模板是 `[]`，什么都不碰。

## 本地跑一遍

```bash
npm install
npm test          # 只测纯函数，不需要内核
```

`ctx` 只能在运行器里用：直接把 `main.ts` 当普通模块调用会报「没有运行绑定」，
这是设计如此（宁可报错，也不要让动作在拿不到宿主的情况下悄悄跑出错误结果）。
需要连宿主一起测时，用 `@meow-house/testkit` 的 `createFakeHost`：它在内存里重放
内核的内部接口（`/data`、`/ai`、`/secret/:name`…），按清单权限裁剪，套上运行绑定后
`await host.run(() => action(), { input })` 就能跑你的默认导出。

## 权限怎么写

只声明真正用到的能力，多余的会在安装时吓到用户：

| 声明 | 含义 |
| --- | --- |
| `data:read:news-*` / `data:write:digest` | 读写频道数据（支持 `*`） |
| `ai:call` | 调模型（花的是房主的钱） |
| `net:https://api.example.com` | 联网（只拦 TCP，见插件指南） |
| `outbox:write` / `outbox:deliver` | 入队 / 真发出去（两档分开） |
| `secret:NAME` | 读一个密钥 |

## 发到 npm

包名用 `meow-plugin-<name>`（或 `@你的scope/meow-plugin-<name>`），`package.json`
里的 `meow.apiVersion` 与 `plugin.json` 的 `apiVersion` 必须一致。
别人就能 `meow plugin add meow-plugin-{{id}}@0.1.0` 装上。

> 模板自带 `"private": true`：没写完的插件不该被 `npm publish` 顺手发出去。
> 真要发的时候把它改成 `false`（或删掉这一行）——这一步刻意留成手动的。
