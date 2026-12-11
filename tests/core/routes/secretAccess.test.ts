import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunQuota } from '../../../packages/core/src/agents/quota.ts';
import { actionContextOf, type RunContext } from '../../../packages/core/src/agents/runContext.ts';
import type { ResolvedAction } from '../../../packages/core/src/agents/types.ts';
import { ensureBootstrapAdmin } from '../../../packages/core/src/auth/bootstrap.ts';
import { encryptSecret } from '../../../packages/core/src/config/secrets.ts';
import { createHouse, type House } from '../../../packages/core/src/house.ts';
import { CapabilitySet } from '../../../packages/core/src/permissions/capabilities.ts';
import { makeTempRoot, seedFromExamples } from '../helpers.ts';

/**
 * `secret:` 的验收：**唯一一条「房主给的钥匙」的通道**。
 *
 * 这一组刻意走真 `createHouse`：真配置（`config/secrets.md`）、真 `ConfigStore` 加解密、
 * 真内部路由、真权限闸。只把「正在跑的那次运行」直接塞进 `runCtx`，与 permissionGate
 * 用例同一手法——验的是装配后的实际链路，而不是某个函数单独的行为。
 *
 * 钉死的四件事：
 * 1. 声明了 `secret:<名字>` 才拿得到明文，拿到的东西与登记的一模一样；
 * 2. 没声明一律 403，**且不会因为名字存不存在而给出不同的错误**（否则等于让人试出钥匙清单）；
 * 3. 声明了但房主没登记 → 404（让作者知道该去找房主，而不是改插件）；
 * 4. 审计只记「这班读过哪把钥匙」，不记内容；同一班重复读只记一条。
 */

const MASTER = 'test-master';
const PLAINTEXT = 'sk-live-0123456789abcd';

const opened: House[] = [];

afterEach(async () => {
  for (const house of opened.splice(0)) {
    await house.scheduler.stop();
    await house.reload.close();
    await house.app.close();
    // 关屋之后还要把日志队列排空：`LogStore.append` 是异步串行的，文件级的 afterAll
    // 删临时目录时如果还有一条 `appendFile` 在路上，Windows 上就会撞出 ENOTEMPTY
    await house.logStore.flush();
  }
});

/** 一次动作：权限完全由清单决定（与 `CapabilitySet.from` 的两种来源一致）。 */
function actionWith(permissions: string[]): ResolvedAction {
  const io = { read: [], write: [] };
  return {
    index: 0,
    id: 'needs-secret',
    name: '要读一把钥匙的一步',
    room: 'news-house',
    params: {},
    io,
    capabilities: CapabilitySet.from({ io, permissions }),
    ai: { provider: 'example-openai-compatible', model: 'example-model', temperature: 0.3 },
    onError: 'stop',
    scriptPath: null,
    promptPath: null,
  };
}

async function writeSecrets(root: string, entries: Array<{ name: string; value_enc: string; note?: string }>) {
  await mkdir(path.join(root, 'config'), { recursive: true });
  const lines = ['schema: 1', 'kind: secrets', 'secrets:'];
  for (const entry of entries) {
    lines.push(`  - name: ${entry.name}`, `    value_enc: "${entry.value_enc}"`);
    if (entry.note) lines.push(`    note: ${entry.note}`);
  }
  await writeFile(path.join(root, 'config', 'secrets.md'), `---\n${lines.join('\n')}\n---\n`, 'utf8');
}

async function boot(opts: { permissions?: string[]; registered?: Array<{ name: string; value: string; note?: string }> } = {}) {
  const paths = await makeTempRoot('meow-secret-');
  await seedFromExamples(paths);
  // 示例配置里的 users.md 是占位账号；删掉才能走「首次启动建 owner」这条真路径
  await rm(path.join(paths.config, 'users.md'), { force: true });
  if (opts.registered?.length) {
    await writeSecrets(
      paths.root,
      opts.registered.map((entry) => ({
        name: entry.name,
        value_enc: encryptSecret(entry.value, MASTER),
        note: entry.note,
      })),
    );
  }

  const house = await createHouse({
    paths,
    secret: MASTER,
    agentsDir: path.join(paths.root, 'agents'),
    actionsDir: path.join(paths.root, 'actions'),
    logger: false,
  });
  opened.push(house);

  /** 登记一次「正在跑」的运行，返回可用的请求头。 */
  const register = (token: string, permissions: string[]): { authorization: string } => {
    const context: RunContext = {
      runId: 'run-secret',
      agentId: 'gossip-cat',
      agentIo: { read: [], write: [] },
      agentCapabilities: CapabilitySet.from({ io: { read: [], write: [] }, permissions: [] }),
      quota: new RunQuota({
        limits: { timeoutSec: 30, maxTokens: 0, maxOutputBytes: 0, maxMemoryBytes: 0 },
        deadlineAt: Date.now() + 30_000,
      }),
      ai: { provider: 'example-openai-compatible', model: 'example-model', temperature: 0.3 },
      actions: [actionContextOf(actionWith(permissions))],
      currentIndex: 0,
      usage: { prompt: 0, completion: 0 },
      startedAt: new Date().toISOString(),
      chain: [],
      depth: 0,
      parentRunId: null,
      trigger: 'manual',
      input: null,
      authorizedTargets: [],
    };
    house.runCtx.register(token, context);
    return { authorization: `Bearer ${token}` };
  };

  return { house, paths, register };
}

describe('声明了才拿得到', () => {
  it('拿到的是登记的那一份明文，审计记名字不记内容、同班只记一条', async () => {
    const { house, register } = await boot({
      registered: [{ name: 'push-key', value: PLAINTEXT, note: '推送用' }],
    });
    const headers = register('token-secret-ok', ['secret:push-key']);

    const first = await house.app.inject({ method: 'GET', url: '/api/internal/secret/push-key', headers });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ secret: PLAINTEXT });

    // 循环里反复读同一把钥匙是同一件事：审计只该记一条，否则日志刷屏等于没有审计
    const second = await house.app.inject({ method: 'GET', url: '/api/internal/secret/push-key', headers });
    expect(second.statusCode).toBe(200);

    await house.logStore.flush();
    const reads = await house.logStore.query({ type: 'secret.read', limit: 10 });
    expect(reads).toHaveLength(1);
    expect(reads[0]?.data).toMatchObject({ name: 'push-key' });
    expect(String(reads[0]?.data.agent ?? reads[0]?.agent ?? '')).toContain('gossip');

    // 明文不进日志：这一条比「有没有权限」更值得钉住
    const everything = await house.logStore.query({ limit: 200 });
    expect(JSON.stringify(everything)).not.toContain(PLAINTEXT);
  });

  it('列表只回掩码：面板拿不到全值（明文只往插件那边走一次）', async () => {
    const { house } = await boot({ registered: [{ name: 'push-key', value: PLAINTEXT }] });
    const views = house.config.listNamedSecrets();
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({ name: 'push-key', configured: true, masked: 'sk-****abcd' });
    expect(JSON.stringify(views)).not.toContain(PLAINTEXT);
  });
});

describe('没权限就是 403，且不泄露「这个名字存不存在」', () => {
  it('未声明：登记过的名字与没登记的名字给出同一个 403', async () => {
    const { house, register } = await boot({ registered: [{ name: 'push-key', value: PLAINTEXT }] });
    const headers = register('token-secret-none', []);

    const known = await house.app.inject({ method: 'GET', url: '/api/internal/secret/push-key', headers });
    const unknown = await house.app.inject({ method: 'GET', url: '/api/internal/secret/ghost-key', headers });

    expect(known.statusCode).toBe(403);
    expect(unknown.statusCode).toBe(403);
    // 状态码、错误码、能力名都一样——唯一的差别是回显的名字（那本来就在请求里）
    expect(known.json()).toMatchObject({ error: 'forbidden', capability: 'secret' });
    expect(unknown.json()).toMatchObject({ error: 'forbidden', capability: 'secret' });
    expect(known.json().message).toContain('没有 secret:push-key');
    expect(unknown.json().message).toContain('没有 secret:ghost-key');

    await house.logStore.flush();
    const denied = await house.logStore.query({ type: 'internal.denied', limit: 10 });
    expect(denied).toHaveLength(2);
    expect(denied.every((entry) => entry.data.status === 403)).toBe(true);
  });
});

describe('声明了但房主还没登记', () => {
  it('404 secret-not-found：让作者知道该去找房主，而不是改插件', async () => {
    const { house, register } = await boot();
    const headers = register('token-secret-missing', ['secret:not-configured']);

    const response = await house.app.inject({
      method: 'GET',
      url: '/api/internal/secret/not-configured',
      headers,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: 'secret-not-found' });
    expect(response.json().message).toContain('config/secrets.md');
  });

  it('密文解不开（主密钥变了）：不是 200，也不算越权', async () => {
    const { house, register } = await boot();
    // 手工写一个占位符密文，绕开 saveNamedSecrets 的加密
    await writeSecrets(path.join(house.paths.root), [{ name: 'stale-key', value_enc: 'REPLACE_ME' }]);
    await house.config.loadAll();

    const headers = register('token-secret-stale', ['secret:stale-key']);
    const response = await house.app.inject({ method: 'GET', url: '/api/internal/secret/stale-key', headers });

    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.statusCode).not.toBe(403);
    expect(response.json().error).toMatch(/密文|MEOW_SECRET/);

    await house.logStore.flush();
    // 越权记录里不该出现它：这是房主的配置问题，不是插件越界
    expect(await house.logStore.query({ type: 'internal.denied', limit: 10 })).toEqual([]);
  });
});

describe('面板写入', () => {
  it('留空表示沿用旧密文；列表只回掩码', async () => {
    const { house, paths } = await boot();
    const { password } = await ensureBootstrapAdmin({ store: house.config, paths });
    const login = await house.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'owner', password },
    });
    const cookie = login.cookies[0];
    const headers = { cookie: `${cookie?.name}=${cookie?.value}` };

    const saved = await house.app.inject({
      method: 'PUT',
      url: '/api/config/secrets',
      headers,
      payload: { secrets: [{ name: 'push-key', value: PLAINTEXT, note: '推送用' }] },
    });
    expect(saved.statusCode).toBe(200);

    const listed = await house.app.inject({ method: 'GET', url: '/api/config/secrets', headers });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(PLAINTEXT);
    expect(listed.json().secrets).toEqual([
      { name: 'push-key', note: '推送用', masked: 'sk-****abcd', configured: true },
    ]);

    // 只改备注、不重抄钥匙：value 留空 = 沿用旧密文
    await house.app.inject({
      method: 'PUT',
      url: '/api/config/secrets',
      headers,
      payload: { secrets: [{ name: 'push-key', note: '改了备注' }] },
    });
    expect(house.config.resolveNamedSecret('push-key')).toBe(PLAINTEXT);
    expect(house.config.listNamedSecrets()[0]).toMatchObject({ note: '改了备注', masked: 'sk-****abcd' });

    // 整份覆盖 + 新建时必须给一次明文
    const missing = await house.app.inject({
      method: 'PUT',
      url: '/api/config/secrets',
      headers,
      payload: { secrets: [{ name: 'another-key', note: '没有内容' }] },
    });
    expect(missing.statusCode).toBeGreaterThanOrEqual(400);
    expect(missing.json().error).toContain('还没有内容');
  });
});
