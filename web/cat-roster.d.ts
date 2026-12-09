// web/cat-roster.js 的类型声明：浏览器里直接跑 JS，测试与 tsc 需要这层壳。

import type { CatProfile } from './live-map.js';

/** 六只猫的静态名册，与 agents 目录下各 agent.md 由 tests/web/catRoster.test.ts 绑死。 */
export declare const CAT_ROSTER: CatProfile[];

/** 未知 agent 的兜底立绘，避免对话卡开天窗。 */
export declare const FALLBACK_PORTRAIT: string;

export declare function profileFor(id: string): CatProfile | undefined;
