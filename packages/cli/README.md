# @meow-house/cli

meow-house 的命令行：新建小屋、装插件、体检、本地调试。

## 用法

```bash
npx @meow-house/cli new my-house     # 或装全局后用 meow
cd my-house
npx meow plugin add meow-plugin-rss-reader@1.2.0
npx meow doctor
```

## 命令

| 命令 | 作用 |
| --- | --- |
| `meow new <dir>` | 用内置模板建一座可跑的小屋（配置从 `config-example` 来） |
| `meow plugin add <目录\|tgz\|npm 包名>` | 校验清单 → 摊开权限要求确认 → 安装 → 写 `plugins.lock.json`（失败回滚） |
| `meow plugin list` | 列出已装插件与版本 |
| `meow plugin remove <id>` | 卸载并更新锁 |
| `meow doctor [--json] [--deep]` | 只读体检：配置七件套、数据目录、插件指纹与跨根重名、名册、Node 版本 |
| `meow dev` / `meow boundary` / `meow typecheck` | **仓库维护用**（不是给小屋主人的） |

## 插件包怎么命名

- 官方：`@meow-house/plugin-<id>`
- 社区：`meow-plugin-<name>` 或 `@scope/meow-plugin-<name>`

命名只是约定，识别靠包里的清单（`plugin.json` 的 `kind` / `apiVersion`），不靠包名。
`meow plugin add` 会在装之前把 `permissions` 逐条打印出来，`--yes` 可跳过确认（CI 里禁用）。

## 锁与部署

`plugins.lock.json` 是**唯一真相**：部署按锁安装，不按 semver 浮动。
内核启动时校验锁与磁盘一致，不一致拒绝启动——所以改过插件要重算锁。

## 许可

Apache-2.0。
