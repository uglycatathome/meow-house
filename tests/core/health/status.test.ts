import { describe, expect, it } from 'vitest';
import { buildApp } from '../../../packages/core/src/app.ts';
import type { ConfigStore } from '../../../packages/core/src/config/configStore.ts';
import type { LogStore } from '../../../packages/core/src/logs/store.ts';
import { makeTempRoot } from '../helpers.ts';

function configStub(opts: { loaded?: boolean } = {}): ConfigStore {
  return {
    getSite: () => {
      if (opts.loaded === false) throw new Error('配置尚未加载');
      return { site: { name: 'Meow House' }, runtime: { aiMonthlyBudgetUsd: 5 } };
    },
    getChannels: () => [{ id: 'c1' }, { id: 'c2' }],
    getSourcesRaw: () => [{ id: 's1' }],
    getProvidersRaw: () => [{ id: 'p1' }],
    getUsers: () => [{ username: 'owner' }],
  } as unknown as ConfigStore;
}

describe('/api/health', () => {
  it('没注入任何模块时也能探活，ok 且不编状态', async () => {
    const paths = await makeTempRoot('meow-test-health-');
    const app = await buildApp({ root: paths.root, logger: false });
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ ok: true, core: '@meow-house/core', config: null, logs: null, running: 0 });
    await app.close();
  });

  it('反映配置、日志与正在运行的猫', async () => {
    const paths = await makeTempRoot('meow-test-health-');
    const logStore = {
      dates: async () => ['2026-11-14', '2026-11-15'],
    } as unknown as LogStore;
    const app = await buildApp({
      root: paths.root,
      logger: false,
      config: configStub(),
      logStore,
      runner: { activeAgents: () => ['tabby'] },
    });

    const body = (await app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(body.ok).toBe(true);
    expect(body.running).toBe(1);
    expect(body.runningAgents).toEqual(['tabby']);
    expect(body.config).toMatchObject({
      loaded: true,
      site: 'Meow House',
      channels: 2,
      sources: 1,
      providers: 1,
      users: 1,
    });
    expect(body.logs).toEqual({ days: 2, latest: '2026-11-15' });
    expect(typeof body.uptimeSec).toBe('number');
    await app.close();
  });

  it('配置没加载完时 ok=false，而不是假装健康', async () => {
    const paths = await makeTempRoot('meow-test-health-');
    const app = await buildApp({ root: paths.root, logger: false, config: configStub({ loaded: false }) });
    const body = (await app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(body.ok).toBe(false);
    expect(body.config).toMatchObject({ loaded: false, site: null, channels: 2 });
    await app.close();
  });
});
