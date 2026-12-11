import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { transform } from 'esbuild';
import matter from 'gray-matter';
import type { ActionLibrary } from '../agents/actions.js';
import type { AgentRegistry } from '../agents/registry.js';
import { agentSchema } from '../agents/schema.js';
import type { AgentMetaV3 } from '../agents/types.js';

export class ChangeError extends Error {
  readonly statusCode: number;

  constructor(
    public readonly code: string,
    message: string,
    statusCode = 400,
  ) {
    super(message);
    this.statusCode = statusCode;
  }
}

export interface FileChangeInput {
  path: string;
  content: string;
}

export interface ValidateInput {
  /** 这只猫所在的绝对目录（P9 起由 registry 按扫描结果给，不靠「根 + id」拼） */
  agentDir: string;
  registry: AgentRegistry;
  target: string;
  files: FileChangeInput[];
}

export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 128 * 1024;
export const MAX_TOTAL_BYTES = 256 * 1024;

export const SHARED_FILE = 'prompt.md';

export interface ValidateSharedInput {
  /** 这个动作插件所在的绝对目录（同上） */
  actionDir: string;
  registry: AgentRegistry;
  library: ActionLibrary;
  target: string;
  files: FileChangeInput[];
}

export function referenceUsers(registry: AgentRegistry, actionId: string): string[] {
  return registry
    .list()
    .filter((agent) => agent.actions.some((item) => item.id === actionId && item.mode === 'reference'))
    .map((agent) => agent.id);
}

const ACTION_FILE = /^actions\/([a-z][a-z0-9-]{1,31})\/(prompt\.md|main\.ts)$/;
const MUTABLE_AGENT_FIELDS = new Set(['cat', 'triggers', 'limits', 'ai', 'locale', 'actions']);

/**
 * 医生猫提交的改动要先过这一关，**不是信任它**。
 *
 * 允许改的只有「行为参数」这几类（cat / triggers / limits / ai / locale / actions），
 * `id`、`io`、`capabilities` 一律动不了：`io` 是权限边界，`capabilities` 能扩大它自己的
 * 调用范围——这两样被改，等于让一只出错的猫给自己提权。
 */
export async function validateChanges(input: ValidateInput): Promise<void> {
  const agent = input.registry.get(input.target);
  if (!agent) throw new ChangeError('target-not-found', '目标猫不存在', 404);
  if (input.files.length === 0) throw new ChangeError('empty-change', '至少需要一个文件');
  if (input.files.length > MAX_FILES) throw new ChangeError('too-many-files', `最多 ${MAX_FILES} 个文件`);

  let total = 0;
  for (const file of input.files) {
    assertSafePath(file.path);
    const bytes = Buffer.byteLength(file.content, 'utf8');
    if (bytes > MAX_FILE_BYTES) throw new ChangeError('file-too-large', `${file.path} 超过大小限制`);
    total += bytes;
  }
  if (total > MAX_TOTAL_BYTES) throw new ChangeError('change-too-large', '变更总量超过大小限制');

  for (const file of input.files) {
    const abs = path.join(input.agentDir, file.path);
    if (file.path === 'agent.md') {
      await assertExistingFile(abs, file.path);
      const oldData = (await readAgentFrontMatter(abs)) as Record<string, unknown>;
      assertAgentMd(oldData, file.content);
      continue;
    }
    const match = ACTION_FILE.exec(file.path);
    if (!match) throw new ChangeError('forbidden-path', `不允许修改 ${file.path}`, 403);
    const actionId = match[1]!;
    const instance = agent.actions.find((item) => item.id === actionId);
    if (!instance || instance.mode !== 'copy') {
      throw new ChangeError('not-copy-action', `${actionId} 不是 copy 模式，不能修改`, 403);
    }
    await assertExistingFile(abs, file.path);
    if (file.path.endsWith('main.ts')) {
      // 语法错要在提案阶段就拦下：应用后再由下一次运行炸出来，没人知道是谁改坏的
      try {
        await transform(file.content, { loader: 'ts', format: 'esm' });
      } catch (error) {
        throw new ChangeError('invalid-script', error instanceof Error ? error.message : '脚本语法错误', 422);
      }
    }
  }
}

export async function validateSharedChange(input: ValidateSharedInput): Promise<void> {
  if (input.files.length !== 1) {
    throw new ChangeError('forbidden-path', '共享库提案只能包含一个 prompt.md', 403);
  }
  const file = input.files[0]!;
  if (file.path !== SHARED_FILE) {
    throw new ChangeError('forbidden-path', `不允许修改 ${file.path}`, 403);
  }
  const bytes = Buffer.byteLength(file.content, 'utf8');
  if (bytes > MAX_FILE_BYTES) {
    throw new ChangeError('file-too-large', `${file.path} 超过大小限制`);
  }

  const meta = input.library.get(input.target);
  if (!meta) throw new ChangeError('action-not-found', `共享 action ${input.target} 不存在`, 404);
  if (!meta.prompt) throw new ChangeError('action-has-no-prompt', `${input.target} 没有 prompt 文件`, 409);
  await assertExistingFile(path.join(input.actionDir, SHARED_FILE), SHARED_FILE);
  // 没人引用的共享 prompt 改了也不影响任何猫，提案必然是白忙——直接拒，别让审核页堆积
  if (referenceUsers(input.registry, input.target).length === 0) {
    throw new ChangeError('shared-unused', `${input.target} 没有被任何猫以引用模式使用`, 409);
  }

  if (!matter(file.content).content.trim()) {
    throw new ChangeError('prompt-empty', '提示词内容为空', 422);
  }
}

async function assertExistingFile(abs: string, label: string): Promise<void> {
  const stat = await lstat(abs).catch(() => null);
  // 符号链接也拒：它能把写入引到目录外
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
    throw new ChangeError('file-not-found', `${label} 不存在或不是普通文件`, 404);
  }
}

function assertSafePath(value: string): void {
  if (value.startsWith('/') || value.startsWith('\\') || value.includes('\0')) {
    throw new ChangeError('forbidden-path', `非法路径 ${value}`, 403);
  }
  const normalized = path.posix.normalize(value.split(path.sep).join('/'));
  if (normalized !== value || normalized.startsWith('..')) {
    throw new ChangeError('forbidden-path', `非法路径 ${value}`, 403);
  }
}

async function readAgentFrontMatter(file: string): Promise<Record<string, unknown>> {
  return matter(await readFile(file, 'utf8')).data as Record<string, unknown>;
}

function assertAgentMd(oldData: Record<string, unknown>, content: string): void {
  const next = matter(content).data as Record<string, unknown>;
  const parsed = agentSchema.safeParse(next);
  if (!parsed.success) throw new ChangeError('invalid-agent', 'agent.md 结构不合法', 422);

  if ('capabilities' in next && stable(next.capabilities) !== stable(oldData.capabilities)) {
    throw new ChangeError('forbidden-field', '不能修改 capabilities', 403);
  }
  for (const key of new Set([...Object.keys(oldData), ...Object.keys(next)])) {
    if (MUTABLE_AGENT_FIELDS.has(key)) continue;
    if (stable(oldData[key]) !== stable(next[key])) {
      throw new ChangeError('forbidden-field', `不能修改字段 ${key}`, 403);
    }
  }

  const oldActions = Array.isArray(oldData.actions) ? (oldData.actions as Array<Record<string, unknown>>) : [];
  const nextActions = Array.isArray(next.actions) ? (next.actions as Array<Record<string, unknown>>) : [];
  // 增删步骤等于换掉整条流水线，不是「修一个错」，不给自动改
  if (oldActions.length !== nextActions.length) {
    throw new ChangeError('forbidden-field', '不能增删 action', 403);
  }
  for (let i = 0; i < nextActions.length; i += 1) {
    const before = oldActions[i] ?? {};
    const after = nextActions[i] ?? {};
    if (before.id !== after.id || before.mode !== after.mode) {
      throw new ChangeError('forbidden-field', '不能修改 action 的 id 或 mode', 403);
    }
    for (const key of Object.keys(after)) {
      if (!['id', 'mode', 'params', 'ai'].includes(key)) {
        throw new ChangeError('forbidden-field', `不能修改 action 字段 ${key}`, 403);
      }
    }
  }
}

/** 键序无关的深比较：YAML 里字段顺序变了不算「改了」。 */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export type { AgentMetaV3 };
