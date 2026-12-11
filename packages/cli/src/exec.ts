import { spawn } from 'node:child_process';
import { CliError } from './errors.js';

/** Windows 上 npm / npx 是 `.cmd`：只能经 shell，而且参数得自己加引号（路径常带空格）。 */
export function shellCommand(command: string, args: string[]): { command: string; args: string[]; shell: boolean } {
  if (process.platform !== 'win32') return { command, args, shell: false };
  return {
    command,
    args: args.map((arg) => (/[\s"]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg)),
    shell: true,
  };
}

export interface RunOptions {
  cwd?: string;
  shell?: boolean;
  /** 失败时要不要把 stderr 拼进错误信息（默认拼） */
  capture?: boolean;
}

/** 跑一个命令并把输出收回来。非零退出 = 抛 CliError，调用方不需要自己判。 */
export async function run(command: string, args: string[], options: RunOptions = {}): Promise<string> {
  const shell = options.shell ?? false;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk) => (out += String(chunk)));
    child.stderr?.on('data', (chunk) => (err += String(chunk)));
    child.on('error', (error) => reject(new CliError(`${command} 起不来：${error.message}`)));
    child.on('close', (code) => {
      if (code === 0) return resolve(out);
      const detail = options.capture === false ? '' : `\n${err.trim()}`;
      reject(new CliError(`${command} ${args.join(' ')} 失败（退出码 ${code ?? '?'}）${detail}`));
    });
  });
}
