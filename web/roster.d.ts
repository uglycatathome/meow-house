// web/roster.js 的类型声明：浏览器里直接跑 JS，tsc 与编辑器需要这层壳。
//
// 这个文件是**生成物**（`npm run roster`），不要手改；派生逻辑与字段口径见
// packages/core/src/plugins/roster.ts。

import type { CatProfile } from './live-map.js';

/** 六只猫的静态名册，由 plugins/builtin 下各 agent.md + plugin.json 派生。 */
export declare const CAT_ROSTER: CatProfile[];

/** 未知 agent 的兜底立绘，避免对话卡开天窗。 */
export declare const FALLBACK_PORTRAIT: string;

export declare function profileFor(id: string): CatProfile | undefined;
