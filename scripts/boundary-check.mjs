#!/usr/bin/env node
/**
 * meow-house 边界门禁。
 *
 * 目的只有一个：让「敏感信息误入」这件事在提交前就被机器拦住，而不是靠人记得。
 * 检查四类问题，任一命中即 exit 1：
 *   1. 禁止路径 —— config/ data/ research/ runtime/ 及 .env、HANDOFF.md
 *   2. 敏感字面量 —— 线上 IP、本机绝对路径、临时域名、家庭描述、疑似真实密钥
 *   3. 可见性与许可 —— 根必须 private，可发布包必须非 private 且 license 一致
 *   4. 私钥文件 —— *.pem / *.key / *.p12 / *.pfx
 *
 * 无第三方依赖，只用 node: 内置模块 —— 这样 npm install 挂了它也能跑，
 * CI 里可以把它放在最前面当第一道闸。
 *
 * 用法：
 *   node scripts/boundary-check.mjs [根目录]
 *   MEOW_BOUNDARY_ROOT=/path node scripts/boundary-check.mjs
 *
 * 行内豁免：在命中行上写 `boundary-allow` 并说明理由。仅用于「文档必须引用被禁字符串」
 * 这类正当场景，滥用等于关掉门禁。
 *
 * 规则在 scripts/boundary-rules.json，本文件与规则文件都在 scanSkipFiles 里
 * —— 因为它们必然包含被禁字面量。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

let rules;
try {
  rules = JSON.parse(readFileSync(path.join(HERE, 'boundary-rules.json'), 'utf8'));
} catch (error) {
  console.error(`无法读取 scripts/boundary-rules.json：${error.message}`);
  process.exit(2);
}

const root = path.resolve(
  process.argv[2] ?? process.env.MEOW_BOUNDARY_ROOT ?? path.join(HERE, '..'),
);

const errors = [];
const warnings = [];
const fail = (rule, file, detail) => errors.push({ rule, file, detail });
const warn = (rule, file, detail) => warnings.push({ rule, file, detail });

function listFiles(base) {
  if (existsSync(path.join(base, '.git'))) {
    try {
      // 只看「将会进仓的文件」：已忽略的 config/ data/ 拷在本地也不会误报
      const out = execFileSync('git', ['-C', base, 'ls-files', '-z'], {
        encoding: 'buffer',
        maxBuffer: 128 * 1024 * 1024,
      });
      const files = out
        .toString('utf8')
        .split('\0')
        .filter(Boolean);
      return { files, mode: 'git' };
    } catch (error) {
      warn('scan', '-', `git ls-files 失败，回退目录遍历：${error.message}`);
    }
  }

  const walkSkip = new Set(rules.walkSkipDirs ?? []);
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walkSkip.has(entry.name)) continue;
        walk(abs);
      } else if (entry.isFile()) {
        files.push(path.relative(base, abs).split(path.sep).join('/'));
      }
    }
  };
  walk(base);
  return { files, mode: 'walk' };
}

const { files, mode } = listFiles(root);

/* ---------- 1. 禁止路径 ---------- */
const allowedPrefixes = rules.allowedPathPrefixes ?? [];
const forbiddenPatterns = (rules.forbiddenPathPatterns ?? []).map((rule) => ({
  ...rule,
  re: new RegExp(rule.pattern),
}));
const allowedFiles = (rules.allowedFilePatterns ?? []).map((pattern) => new RegExp(pattern));

for (const file of files) {
  const allowed = allowedPrefixes.some((prefix) => file.startsWith(prefix));

  const badPrefix = (rules.forbiddenPathPrefixes ?? []).find((prefix) => file.startsWith(prefix));
  if (badPrefix && !allowed) {
    fail('forbidden-path', file, `禁止的路径前缀 ${badPrefix}（DEV-PLAN 4.3 禁入清单）`);
  }

  for (const rule of forbiddenPatterns) {
    if (rule.re.test(file)) fail('forbidden-file', file, rule.why);
  }

  const base = path.basename(file);
  const looksEnv = base === '.env' || (base.startsWith('.env.') && base !== '.env.example');
  if (looksEnv && !allowedFiles.some((re) => re.test(file))) {
    fail('forbidden-file', file, '.env / .env.* 不得进仓，模板请用 .env.example');
  }
}

/* ---------- 2. 敏感字面量 ---------- */
const BINARY_EXT =
  /\.(png|jpe?g|webp|gif|ico|bmp|glb|gltf|wasm|woff2?|ttf|otf|mp4|webm|mp3|zip|gz|br|pdf|bin|exe|dll)$/i;
const skipFiles = new Set(rules.scanSkipFiles ?? []);
const skipPrefixes = rules.scanSkipPrefixes ?? [];

const scanned = [];
for (const file of files) {
  if (skipFiles.has(file)) continue;
  if (skipPrefixes.some((prefix) => file.startsWith(prefix))) continue;
  if (BINARY_EXT.test(file)) continue;

  const abs = path.join(root, file);
  if (!existsSync(abs)) continue;

  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    continue;
  }
  if (text.includes('\0')) continue;
  scanned.push(file);

  const lines = text.split(/\r?\n/);
  for (const rule of rules.bannedStrings ?? []) {
    const re = new RegExp(rule.pattern);
    let hits = 0;
    for (let i = 0; i < lines.length && hits < 3; i += 1) {
      const line = lines[i];
      if (!re.test(line)) continue;
      if (line.includes('boundary-allow')) continue;
      hits += 1;
      fail(`banned:${rule.id}`, `${file}:${i + 1}`, `${rule.why}（命中 /${rule.pattern}/）`);
    }
    if (hits === 3) {
      warn(`banned:${rule.id}`, file, '命中超过 3 处，已截断，先修完这些再跑');
    }
  }
}

/* ---------- 3. 可见性与许可 ---------- */
const visibility = rules.visibility ?? {};
const globToRegExp = (glob) =>
  new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+')}$`);

const publishableRes = (visibility.publishableGlobs ?? []).map(globToRegExp);

const manifests = files.filter(
  (file) => /(^|\/)package\.json$/.test(file) && !file.includes('node_modules/'),
);

for (const file of manifests) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(root, file), 'utf8'));
  } catch (error) {
    fail('package-json', file, `解析失败：${error.message}`);
    continue;
  }

  if (manifest.license !== visibility.license) {
    fail('license', file, `license 必须是 "${visibility.license}"，与 NOTICE 一致`);
  }

  const dir = file.replace(/(^|\/)package\.json$/, '');
  const isRoot = file === 'package.json';
  const isPublishable = publishableRes.some((re) => re.test(dir));

  if (isRoot) {
    if (visibility.rootMustBePrivate && manifest.private !== true) {
      fail('visibility', file, '仓库根必须 "private": true，防止整仓被误发布');
    }
    continue;
  }

  if (isPublishable) {
    if (manifest.private === true) {
      fail('visibility', file, '可发布包不得设置 "private": true（npm publish 会静默跳过）');
    }
    const scope = visibility.requiredScope ?? '';
    if (typeof manifest.name !== 'string' || !manifest.name.startsWith(scope)) {
      fail('naming', file, `包名必须以 ${scope} 开头，当前为 ${String(manifest.name)}`);
    }
  } else if (manifest.private !== true) {
    warn('visibility', file, '未声明 "private": true，存在被误发布的可能');
  }
}

/* ---------- 输出 ---------- */
const modeLabel =
  mode === 'git' ? 'git ls-files（将进仓的文件）' : '目录遍历（尚未 git init）';

console.log('meow-house 边界门禁');
console.log(`  根目录   ${root}`);
console.log(`  扫描方式 ${modeLabel}`);
console.log(`  文件     ${files.length} 个（内容检查 ${scanned.length} 个）`);

if (files.length === 0) {
  warn('scan', '-', '没有扫描到任何文件：是否忘了 git add？（空仓会假通过）');
}

if (warnings.length > 0) {
  console.log(`\n警告 ${warnings.length} 条：`);
  for (const item of warnings) {
    console.log(`  ! [${item.rule}] ${item.file} — ${item.detail}`);
  }
}

if (errors.length > 0) {
  console.log(`\n拦截 ${errors.length} 处：`);
  for (const item of errors) {
    console.log(`  x [${item.rule}] ${item.file} — ${item.detail}`);
  }
  console.log('\n结论：不通过。修掉以上问题再提交。');
  process.exit(1);
}

console.log('\n结论：通过。');
