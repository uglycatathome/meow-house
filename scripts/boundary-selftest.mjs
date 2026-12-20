#!/usr/bin/env node
/**
 * 边界门禁的自测。
 *
 * 门禁最大的风险不是「漏拦」，而是「它坏了但没人知道」——一个永远返回 0 的检查
 * 比没有检查更危险，因为它给了虚假的安全感。所以每类规则都必须在假仓库里
 * 被证明「真的会变红」。
 *
 * 用法：npm run boundary:selftest
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECKER = path.join(HERE, 'boundary-check.mjs');

const ROOT_MANIFEST = JSON.stringify(
  { name: 'meow-house', version: '0.0.1', private: true, license: 'Apache-2.0' },
  null,
  2,
);
const PKG_MANIFEST = JSON.stringify(
  { name: '@meow-house/core', version: '0.0.1', license: 'Apache-2.0' },
  null,
  2,
);

const base = () => ({
  'package.json': ROOT_MANIFEST,
  'README.md': '# fixture\n',
  'packages/core/package.json': PKG_MANIFEST,
});

const cases = [
  {
    name: '干净仓库应通过',
    files: base(),
    expect: 0,
  },
  {
    name: '禁止路径 config/ 应被拦',
    files: { ...base(), 'config/users.md': '---\nkind: users\n---\n' },
    expect: 1,
    rule: 'forbidden-path',
  },
  {
    name: '禁止路径 data/ 应被拦',
    files: { ...base(), 'data/channels/example/2026-01-01.md': '# 记录\n' },
    expect: 1,
    rule: 'forbidden-path',
  },
  {
    name: '.env 应被拦',
    files: { ...base(), '.env': 'MEOW_SECRET=abc\n' },
    expect: 1,
    rule: 'forbidden-file',
  },
  {
    name: 'HANDOFF.md 应被拦',
    files: { ...base(), 'docs/HANDOFF.md': '# 交接\n' },
    expect: 1,
    rule: 'forbidden-file',
  },
  {
    name: '线上 IP 应被拦',
    // 用 example.com 的公网地址做样本：规则要能拦「任意公网 IPv4」，
    // 而样本本身不能是任何人的真实主机地址
    files: { ...base(), 'docs/note.md': '部署在 93.184.216.34 上\n' },
    expect: 1,
    rule: 'banned:prod-ip',
  },
  {
    name: '本机绝对路径应被拦',
    files: { ...base(), 'src/a.ts': 'const root = "C:/Users/nobody/x";\n' },
    expect: 1,
    rule: 'banned:local-path-win',
  },
  {
    // 真实踩过的坑：web/assets 里的 manifest.json 把路径转义成了双反斜杠，
    // 只匹配单反斜杠的规则会漏掉它。
    name: 'JSON 里转义后的 Windows 路径应被拦',
    files: {
      ...base(),
      'web/assets/models/home/manifest.json': '{"error":"ENOENT: open \'C:\\\\Users\\\\nobody\\\\x\'"}\n',
    },
    expect: 1,
    rule: 'banned:win-abs-path',
  },
  {
    name: '回环与内网 IP 不应误报',
    files: {
      ...base(),
      'src/c.ts': 'const u = "http://127.0.0.1:3000/api";\nconst lan = "192.168.1.5";\nconst docker = "172.17.0.2";\n',
    },
    expect: 0,
  },
  {
    name: '普通 URL 不应误报',
    files: { ...base(), 'src/b.ts': 'const u = "https://example.com/a";\nconst m = "key: value";\n' },
    expect: 0,
  },
  {
    name: 'docker-compose 挂载路径不应误报为 Windows 绝对路径',
    files: {
      ...base(),
      'docker-compose.yml': 'services:\n  app:\n    volumes:\n      - ./config:/app/config\n      - ./data:/app/data\n',
    },
    expect: 0,
  },
  {
    name: '家庭描述应被拦',
    files: { ...base(), 'docs/profile.md': '画像：单薪，有一个未满周岁的孩子\n' },
    expect: 1,
    rule: 'banned:family-newborn',
  },
  {
    name: '行内 boundary-allow 应豁免',
    files: {
      ...base(),
      'docs/note.md': '历史曾用 93.184.216.34 部署 boundary-allow 仅用于说明\n',
    },
    expect: 0,
  },
  {
    name: '可发布包设 private 应被拦',
    files: {
      ...base(),
      'packages/core/package.json': JSON.stringify(
        { name: '@meow/core', version: '0.0.1', license: 'Apache-2.0', private: true },
        null,
        2,
      ),
    },
    expect: 1,
    rule: 'visibility',
  },
  {
    name: 'license 不一致应被拦',
    files: {
      ...base(),
      'packages/core/package.json': JSON.stringify(
        { name: '@meow/core', version: '0.0.1', license: 'MIT' },
        null,
        2,
      ),
    },
    expect: 1,
    rule: 'license',
  },
  {
    name: '根未声明 private 应被拦',
    files: {
      ...base(),
      'package.json': JSON.stringify({ name: 'meow-house', license: 'Apache-2.0' }, null, 2),
    },
    expect: 1,
    rule: 'visibility',
  },
];

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'meow-boundary-selftest-'));
let failures = 0;

const materialize = (name, files) => {
  const dir = path.join(tmpRoot, name);
  for (const [relative, content] of Object.entries(files)) {
    const abs = path.join(dir, relative);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
};

try {
  console.log('边界门禁自测');
  for (const testCase of cases) {
    const dir = materialize(testCase.name, testCase.files);
    let status = 0;
    let output = '';
    try {
      output = execFileSync(process.execPath, [CHECKER, dir], { encoding: 'utf8' });
    } catch (error) {
      status = typeof error.status === 'number' ? error.status : -1;
      output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
    }

    const codeOk = status === testCase.expect;
    const ruleOk = testCase.rule ? output.includes(`[${testCase.rule}]`) : true;
    const passed = codeOk && ruleOk;

    if (!passed) {
      failures += 1;
      console.log(`  x ${testCase.name}`);
      console.log(`      期望 exit ${testCase.expect}${testCase.rule ? ` 且命中 [${testCase.rule}]` : ''}`);
      console.log(`      实际 exit ${status}`);
      console.log(
        output
          .split('\n')
          .map((line) => `      | ${line}`)
          .join('\n'),
      );
    } else {
      console.log(`  ok ${testCase.name}`);
    }
  }
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`\n自测失败 ${failures} / ${cases.length}：门禁本身有问题，先修门禁。`);
  process.exit(1);
}
console.log(`\n自测通过 ${cases.length} / ${cases.length}：门禁该红的地方都会红。`);
