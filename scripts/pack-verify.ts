import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractTgz } from '../packages/cli/src/tar.js';

/**
 * 发布前验收：**真的 pack 一遍，再真的装进一个干净的消费者目录跑起来。**
 *
 * 为什么不能只跑测试：`packages/<pkg>/exports` 指错（指回 TS 源码）、`files` 漏了
 * `dist`、`bin` 指向不存在的路径——这几种错在仓库里全都测不出来（本仓靠 tsconfig
 * paths 与 vitest 别名绕过包解析），但用户 `npm i` 之后一次都跑不起来。
 *
 * 做法是刻意「不联网」的：把 tarball 解到 `<repo>/.tmp/…/consumer/node_modules`，
 * 依赖由 Node 沿目录往上找到仓库自己的 `node_modules`。所以这条验收不需要 registry，
 * 也不会假装「装依赖成功」。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES = ['sdk', 'testkit', 'core', 'cli'] as const;
const SCOPE = '@meow-house';

interface PackResult {
  filename: string;
  files: Array<{ path: string }>;
}

async function capture(command: string, args: string[], cwd: string): Promise<string> {
  const shell = process.platform === 'win32';
  // shell 模式下**命令本身**也要引号：Windows 上 node 常装在带空格的
  // Program Files 目录里，不包引号会被 cmd 在空格处截断。
  const quote = (value: string): string => (/[\s"]/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value);
  const prepared = shell ? args.map(quote) : args;
  const executable = shell ? quote(command) : command;
  return new Promise((resolve, reject) => {
    const child = spawn(executable, prepared, { cwd, shell, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk) => (out += String(chunk)));
    child.stderr?.on('data', (chunk) => (err += String(chunk)));
    child.on('error', (error) => reject(new Error(`${command} 起不来：${error.message}`)));
    child.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${command} ${args.join(' ')} 失败（退出码 ${code ?? '?'}）\n${err.trim()}`));
    });
  });
}

async function main(): Promise<void> {
  const tmpRoot = path.join(repoRoot, '.tmp');
  const work = path.join(tmpRoot, `pack-verify-${process.pid}`);
  const tarballs = path.join(work, 'tarballs');
  const consumer = path.join(work, 'consumer');
  // 先清上一次中断留下的 pack-verify-*：每跑一次新建一个，不清就会在 .tmp 里越攒越多
  // （本机攒下过三份 6MB 的 tarball，正是因为第一次跑挂了没走到 finally）。
  for (const entry of await readdir(tmpRoot).catch(() => [] as string[])) {
    if (entry.startsWith('pack-verify-')) {
      await rm(path.join(tmpRoot, entry), { recursive: true, force: true });
    }
  }
  await mkdir(tarballs, { recursive: true });
  await mkdir(consumer, { recursive: true });

  const version = (JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string })
    .version;
  const problems: string[] = [];

  try {
    console.log(`pack 四个包（版本 ${version}）→ ${path.relative(repoRoot, work)}`);
    const marks: string[] = [];

    for (const pkg of PACKAGES) {
      const raw = await capture('npm', ['pack', '--pack-destination', tarballs, '--json'], path.join(repoRoot, 'packages', pkg));
      let parsed: PackResult[] = [];
      try {
        // npm 11 起 `pack --json` 回的是「按包名索引的对象」，更早的版本回数组。
        // 两种都认：这段脚本的价值在「真解包再 import」，不该被 npm 的输出形状卡住。
        const start = raw.search(/[[{]/);
        const payload = JSON.parse(raw.slice(start)) as PackResult[] | Record<string, PackResult>;
        parsed = Array.isArray(payload) ? payload : Object.values(payload);
      } catch {
        throw new Error(`npm pack ${pkg} 的输出读不懂：${raw.slice(0, 200)}`);
      }
      const packed = parsed[0];
      if (!packed) throw new Error(`npm pack ${pkg} 没有产出`);
      const tarball = path.join(tarballs, packed.filename);

      const paths = packed.files.map((entry) => entry.path);
      // 这两条就是「发布包里有没有源码 / 有没有产物」的唯一证据
      if (paths.some((entry) => entry.startsWith('src/'))) problems.push(`${pkg}: tarball 里带了 src/（files 没收敛）`);
      if (!paths.includes('dist/index.js')) problems.push(`${pkg}: tarball 里没有 dist/index.js`);
      if (!paths.includes('dist/index.d.ts')) problems.push(`${pkg}: tarball 里没有 dist/index.d.ts（类型没发出去）`);
      if (pkg === 'cli' && !paths.some((entry) => entry.startsWith('templates/'))) {
        problems.push('cli: tarball 里没有 templates/（meow new 会失效）');
      }

      const target = path.join(consumer, 'node_modules', SCOPE, pkg);
      await mkdir(target, { recursive: true });
      await extractTgz(tarball, target);
      marks.push(`${pkg} ${packed.files.length} 个文件`);
    }
    console.log(`解包到 consumer/node_modules/${SCOPE}/*：${marks.join(' / ')}`);

    // 消费者目录里的 probe：像真正的用户一样 import 一遍
    const probe = [
      `import { readFile } from 'node:fs/promises';`,
      ``,
      `const sdk = await import('${SCOPE}/sdk');`,
      `const core = await import('${SCOPE}/core');`,
      `const testkit = await import('${SCOPE}/testkit');`,
      ``,
      `const need = {`,
      `  sdk: ['validateManifest', 'parsePermission', 'resolvePluginLocation', 'writeLock', 'readManifestFile'],`,
      `  core: ['createHouse', 'buildApp', 'resolveHousePaths'],`,
      `  testkit: ['createFakeHost', 'checkContract'],`,
      `};`,
      `const seen = { sdk, core, testkit };`,
      `const missing = [];`,
      `for (const [name, keys] of Object.entries(need)) {`,
      `  for (const key of keys) if (typeof seen[name][key] !== 'function') missing.push(\`\${name}.\${key}\`);`,
      `}`,
      `if (missing.length) {`,
      `  console.error('导出缺失：' + missing.join(', '));`,
      `  process.exit(1);`,
      `}`,
      ``,
      `// 类型声明得在：只有 JS 的包对 TS 用户等于不可用`,
      `for (const pkg of ['sdk', 'core', 'testkit', 'cli']) {`,
      `  const text = await readFile(new URL(\`./node_modules/${SCOPE}/\${pkg}/package.json\`, import.meta.url), 'utf8');`,
      `  const manifest = JSON.parse(text);`,
      `  if (manifest.version !== ${JSON.stringify(version)}) {`,
      `    console.error(\`\${pkg} 版本是 \${manifest.version}，期望 ${version}\`);`,
      `    process.exit(1);`,
      `  }`,
      `}`,
      `console.log('sdk / core / testkit：导出与版本都对得上');`,
      ``,
    ].join('\n');
    await writeFile(path.join(consumer, 'probe.mjs'), probe, 'utf8');
    await capture(process.execPath, ['probe.mjs'], consumer);

    // CLI 的 bin 也跑一遍：发布包里 bin 指错是最常见也最难自查的一种
    const bin = path.join(consumer, 'node_modules', SCOPE, 'cli', 'dist', 'main.js');
    const printed = (await capture(process.execPath, [bin, '--version'], consumer)).trim();
    if (printed !== version) problems.push(`cli --version 输出 ${printed}，期望 ${version}`);

    const made = await capture(process.execPath, [bin, 'new', 'pack-probe', '--dir', 'pack-probe'], consumer);
    if (!/已生成/.test(made)) problems.push(`meow new 在消费者目录里没成功：${made.slice(0, 120)}`);
    const madeManifest = JSON.parse(
      await readFile(path.join(consumer, 'pack-probe', 'plugin.json'), 'utf8').catch(() => '{}'),
    ) as { id?: string };
    if (madeManifest.id !== 'pack-probe') problems.push('meow new 生成出来的 plugin.json 不对');
    console.log(`cli --version = ${printed}；meow new 在消费者目录里生成成功（模板随包发出去了）`);

    if (problems.length > 0) {
      console.error('\n发布包验收失败：');
      for (const line of problems) console.error(`  - ${line}`);
      process.exitCode = 1;
      return;
    }
    console.log('\n通过：四个包 pack 之后在干净目录里可 import、类型齐全、CLI 可执行、模板可用。');
  } finally {
    await rm(work, { recursive: true, force: true });
    // 目录都不在了就别留空壳
    const tmpRoot = path.join(repoRoot, '.tmp');
    const left = await readdir(tmpRoot).catch(() => [] as string[]);
    if (left.length === 0) await rm(tmpRoot, { recursive: true, force: true });
  }
}

await main();
