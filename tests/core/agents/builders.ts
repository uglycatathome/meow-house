import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * 造猫与 action 的 md。
 *
 * **一律用数组 `.join('\n')` 拼，不要写成单引号字符串相加**：门禁的 `win-abs-path` 规则
 * 会把「键名 + 冒号 + 反斜杠」误认成盘符路径（交接文档 §5.9），只能用这种形状绕开。
 */
export function actionMd(opts: {
  id: string;
  name?: string;
  room?: string;
  params?: string;
  io?: string;
  ai?: string;
  onError?: string;
  script?: string | null;
  prompt?: string | null;
}): string {
  return [
    '---',
    'schema: 1',
    `id: ${opts.id}`,
    `name: ${opts.name ?? opts.id}`,
    `room: ${opts.room ?? 'news-house'}`,
    opts.params ?? 'params: []',
    opts.io ?? 'io: { read: [], write: [] }',
    opts.ai ?? 'ai: null',
    `onError: ${opts.onError ?? 'stop'}`,
    `script: ${opts.script === undefined ? 'main.ts' : (opts.script ?? 'null')}`,
    `prompt: ${opts.prompt ?? 'null'}`,
    '---',
    '',
  ].join('\n');
}

export function agentMd(opts: {
  id: string;
  /** 猫的显示名，默认与 id 相同（测试里不用每次都编名字） */
  name?: string;
  breed?: string;
  /** 已经拼好的 action 列表行，每行一个 `  - { id: ..., mode: ..., params: ... }` */
  actions: string[];
  triggers?: string[];
  limits?: string;
  io?: string;
  ai?: string;
}): string {
  return [
    '---',
    'schema: 3',
    `id: ${opts.id}`,
    `cat: { name: ${opts.name ?? opts.id}, role: 测试, breed: ${opts.breed ?? '短毛'}, palette: { coat: "#000", accent: "#fff" } }`,
    'triggers:',
    ...(opts.triggers ?? ['  - manual: true']),
    `limits: ${opts.limits ?? '{ timeoutSec: 30, retries: 0, maxConcurrent: 1, misfire: skip }'}`,
    `ai: ${opts.ai ?? '{ provider: fake, model: fake-model, temperature: 0.3 }'}`,
    `io: ${opts.io ?? '{ read: [], write: [] }'}`,
    'actions:',
    ...opts.actions,
    '---',
    '',
  ].join('\n');
}

/** 写一个 action 目录（action.md + 可选的脚本文件）。 */
export async function writeAction(
  actionsDir: string,
  id: string,
  opts: { md?: Parameters<typeof actionMd>[0]; scriptBody?: string | null } = {},
): Promise<void> {
  const dir = path.join(actionsDir, id);
  await mkdir(dir, { recursive: true });
  const md = opts.md ?? { id };
  await writeFile(path.join(dir, 'action.md'), actionMd(md), 'utf8');
  const script = md.script === undefined ? 'main.ts' : md.script;
  if (script) {
    const body = opts.scriptBody ?? 'export default async () => undefined;\n';
    await mkdir(path.dirname(path.join(dir, script)), { recursive: true });
    await writeFile(path.join(dir, script), body, 'utf8');
  }
}

/** 写一只猫的目录（agent.md）。 */
export async function writeAgent(
  agentsDir: string,
  id: string,
  opts: Omit<Parameters<typeof agentMd>[0], 'id'>,
): Promise<void> {
  const dir = path.join(agentsDir, id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'agent.md'), agentMd({ id, ...opts }), 'utf8');
}
