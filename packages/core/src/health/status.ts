import type { ConfigStore } from '../config/configStore.js';
import type { LogStore } from '../logs/store.js';

/**
 * `/api/health` 的数据来源。
 *
 * 探活接口最怕两件事：一是重（被监控每秒打一次，不能每次都遍历磁盘），
 * 二是骗人（永远返回 ok，出事时看不出哪里不对）。所以这里只做轻量读取：
 * 配置是否加载、日志覆盖几天、有没有猫在跑，全部是内存态或一次 readdir。
 */

/** 运行中的猫。真正的 Runner 在 P1 第 4 段接入，这里只要「能报出 id」这一件事。 */
export interface RunningAgentsPort {
  activeAgents(): string[];
}

export interface HealthDeps {
  version: string;
  coreName?: string;
  startedAt?: Date;
  config?: ConfigStore;
  logStore?: LogStore;
  runner?: RunningAgentsPort;
  now?: () => Date;
}

export interface HealthPayload {
  ok: boolean;
  now: string;
  core: string;
  version: string;
  uptimeSec: number | null;
  running: number;
  runningAgents: string[];
  config: {
    loaded: boolean;
    site: string | null;
    channels: number;
    sources: number;
    providers: number;
    users: number;
  } | null;
  logs: { days: number; latest: string | null } | null;
}

export async function collectHealth(deps: HealthDeps): Promise<HealthPayload> {
  const now = (deps.now ?? (() => new Date()))();
  let config: HealthPayload['config'] = null;
  let ok = true;

  if (deps.config) {
    let loaded = true;
    let site: string | null = null;
    try {
      site = deps.config.getSite().site.name;
    } catch {
      // getSite() 抛错 = 配置还没 loadAll()，这是「没就绪」而不是「坏了」
      loaded = false;
      ok = false;
    }
    config = {
      loaded,
      site,
      channels: deps.config.getChannels().length,
      sources: deps.config.getSourcesRaw().length,
      providers: deps.config.getProvidersRaw().length,
      users: deps.config.getUsers().length,
    };
  }

  let logs: HealthPayload['logs'] = null;
  if (deps.logStore) {
    const dates = await deps.logStore.dates();
    logs = { days: dates.length, latest: dates.length > 0 ? dates[dates.length - 1]! : null };
  }

  const runningAgents = deps.runner?.activeAgents() ?? [];

  return {
    ok,
    now: now.toISOString(),
    core: deps.coreName ?? '@meow-house/core',
    version: deps.version,
    uptimeSec: deps.startedAt ? Math.max(0, Math.round((now.getTime() - deps.startedAt.getTime()) / 1000)) : null,
    running: runningAgents.length,
    runningAgents,
    config,
    logs,
  };
}
