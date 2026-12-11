import { validateManifest } from '@meow-house/sdk';

export interface ContractReport {
  ok: boolean;
  issues: string[];
}

/**
 * 契约测试：一个插件包要能被内核安全加载，必须同时满足
 * 1. 清单通过 validateManifest
 * 2. 声明了 entry（action/agent）或 panel（panel）
 * 3. fixtures/ 里的每个用例都有 input 与 expected 两份
 *
 * P5 起由 CI 的 plugin-conformance job 对 plugins/builtin/** 全量跑。
 */
export function checkContract(manifest: unknown, files: readonly string[]): ContractReport {
  const issues: string[] = [];

  const result = validateManifest(manifest);
  if (!result.ok) {
    for (const issue of result.issues) issues.push(`${issue.field}: ${issue.message}`);
    return { ok: false, issues };
  }

  const { kind, entry, panel } = result.manifest;
  if ((kind === 'action' || kind === 'agent') && !entry) {
    issues.push('entry: action/agent 必须声明入口文件');
  }
  if (kind === 'panel' && !panel) {
    issues.push('panel: panel 类必须声明面板页（相对路径，如 dist/panel.html）');
  }

  const fixtures = files.filter((file) => file.startsWith('fixtures/'));
  const inputs = fixtures.filter((file) => file.endsWith('/input.json'));
  for (const input of inputs) {
    const expected = input.replace(/input\.json$/, 'expected.json');
    if (!fixtures.includes(expected)) {
      issues.push(`fixtures: ${input} 缺少对应的 expected.json`);
    }
  }

  return { ok: issues.length === 0, issues };
}
