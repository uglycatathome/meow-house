import type { DelivererInput, RunActionInfo } from '@meow-house/sdk';

/**
 * 宿主 ↔ 插件子进程之间的 IPC 报文。
 *
 * 为什么不用真 HTTP（老仓的 `MIMI_API` + `MIMI_TOKEN`）：现在的动作只通过 `ctx` 说话，
 * `ctx` 最终落到一个 `call(token, path, options)` 上。把它接到 IPC 之后：
 * - **不用先 listen**，测试里 `createHouse()` 直接能跑动作（老仓必须起端口）；
 * - 不占端口、不经过一次 TCP 编解码，Windows 上的端口冲突也一并消失；
 * - 走的仍是**同一条真内部路由**（token 校验、io 校验、`internal.denied` 记录、
 *   角色闸一条不少）——只是传输层从 socket 换成 pipe。
 *
 * 一次性 token 留在**宿主**这一侧：子进程发来的只是一句「我要调 /data」，
 * 票由宿主贴上去。子进程拿不到票，也就没法伪造另一次运行的身份。
 */

/** 子进程 → 宿主 */
export type ChildToHost =
  /** 动作里的 `console.log`（含被 SDK 包过的那些），进运行记录的「标准输出」 */
  | { t: 'stdout'; line: string }
  /** `binding.setState`：房里的猫换姿势 */
  | { t: 'state'; state: string }
  /** 自己报的 RSS，宿主用来按插件计量内存（`memory` 配额就靠它） */
  | { t: 'rss'; bytes: number }
  /** 请求宿主代调内部接口 */
  | { t: 'call'; id: number; path: string; method?: 'GET' | 'POST' | 'PUT'; body?: unknown }
  /** 这一步跑完了（成功或失败都走它，异常退出就没有这条） */
  | { t: 'done'; ok: true; value: unknown }
  | { t: 'done'; ok: false; error: { message: string; stack?: string; name?: string } };

/** 宿主 → 子进程 */
export type HostToChild =
  | { t: 'start'; spec: StartSpec }
  | { t: 'call-result'; id: number; ok: true; value: unknown }
  | { t: 'call-result'; id: number; ok: false; error: string };

/** 一次动作执行的全部入参。子进程不读环境变量、不读命令行参数，只认这条报文。 */
export interface StartSpec {
  /** 打包产物绝对路径；`prompt` 模式没有产物（走 SDK 的 runPromptAction） */
  bundle: string | null;
  mode: 'script' | 'prompt' | 'deliver';
  /**
   * 清单里 `net:` 的联网前缀（`https://api.example.com` 这一截）。
   * `null` = 没有清单、内核信任的插件，不装闸门。空数组 = 声明了 net 一个都不允许。
   */
  net: string[] | null;
  /** 动作信息；`deliver` 模式没有「动作」，留空 */
  action?: RunActionInfo;
  /** `deliver` 模式的入参（一条待投递的消息 + 这一条渠道的配置） */
  deliver?: DelivererInput;
  binding: {
    agentId: string;
    runId: string;
    trigger: string;
    chain: string[];
    depth: number;
    parentRunId: string | null;
    authorizedTargets: string[];
    input: unknown;
  };
  /** 0 = 不限。超了宿主会直接杀掉这个子进程（见 `executor.ts`） */
  memoryLimitBytes: number;
}
