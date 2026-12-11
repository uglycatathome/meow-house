import { mkdir } from 'node:fs/promises';
import { CliError } from './errors.js';
import { run } from './exec.js';

/**
 * 解一个 `.tgz`（npm 包的形状：根目录是 `package/`）。
 *
 * 为什么不给 CLI 加 `tar` 依赖：一个解包动作不值得往供应链里塞一个包。
 * 为什么不能直接用系统 tar 就完事：Windows 上 PATH 里常是 **GNU tar**（Git 自带），
 * 它会把 `C:\...` 里的冒号当成 rsh 的「主机名」，报 `Cannot connect to C:`。
 * 加 `--force-local` 能救 GNU tar，但 BSD tar（Windows 自带的 libarchive）不认这个选项，
 * 所以先问一下它是谁，再决定带不带。
 */

let gnu: boolean | null = null;

async function isGnuTar(): Promise<boolean> {
  if (gnu !== null) return gnu;
  try {
    const out = await run('tar', ['--version']);
    gnu = /GNU tar/i.test(out);
  } catch {
    gnu = false;
  }
  return gnu;
}

/** Windows 路径交给 tar 时要换成正斜杠：GNU tar 会把反斜杠当转义（`\01` → 0x01）。 */
function asArgument(target: string): string {
  return process.platform === 'win32' ? target.replaceAll('\\', '/') : target;
}

export async function extractTgz(tarball: string, dest: string): Promise<void> {
  await mkdir(dest, { recursive: true });
  const args = ['-xzf', asArgument(tarball), '-C', asArgument(dest), '--strip-components=1'];
  if (await isGnuTar()) args.unshift('--force-local');
  try {
    await run('tar', args);
  } catch (error) {
    throw new CliError(
      `解包失败：${tarball}\n${error instanceof Error ? error.message : String(error)}\n（本机没有可用的 tar？Windows 10+ / macOS 自带）`,
    );
  }
}
