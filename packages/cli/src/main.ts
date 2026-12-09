#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';

const CLI_VERSION = '0.0.1';

/** 转发子进程输出并等它退出；stdio inherit 让 CI 里日志直接可见 */
function runInherit(
  command: string,
  args: string[],
  options: { shell?: boolean } = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: 'inherit',
      shell: options.shell ?? false,
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

const HELP = `meow — meow-house 命令行（v${CLI_VERSION}）

用法：
  meow dev                      本地启动内核（127.0.0.1:3000，需先 npm install）
  meow boundary                 跑边界门禁（私有路径 / 敏感串 / 可见性）
  meow typecheck                类型检查
  meow plugin add <pkg>@<ver>   安装插件并写入 plugins.lock.json（P6）
  meow doctor --data            体检 data/ 目录（P6）
  meow help                     显示本帮助

当前处于 P0：dev / boundary 可用，plugin / doctor 会在 P6 落地。
`;

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;

  switch (command) {
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return 0;

    case '--version':
    case '-v':
    case 'version':
      process.stdout.write(`${CLI_VERSION}\n`);
      return 0;

    case 'boundary':
      return runInherit(process.execPath, [
        path.join(process.cwd(), 'scripts', 'boundary-check.mjs'),
      ]);

    case 'dev':
      process.stdout.write('请用 npm run dev（tsx watch packages/core/src/main.ts）\n');
      return 0;

    case 'typecheck':
      // Windows 上 npm 是 .cmd，必须走 shell
      return runInherit('npm', ['run', 'typecheck'], {
        shell: process.platform === 'win32',
      });

    case 'plugin':
    case 'doctor':
      process.stderr.write(
        `meow ${command} 在 P0 尚未落地（计划 P6），参数：${rest.join(' ') || '无'}\n`,
      );
      return 2;

    default:
      process.stderr.write(`未知子命令：${command}\n\n${HELP}`);
      return 2;
  }
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url.endsWith(
  path.basename(process.argv[1]),
);
if (invokedDirectly) {
  const code = await main();
  process.exitCode = code;
}
