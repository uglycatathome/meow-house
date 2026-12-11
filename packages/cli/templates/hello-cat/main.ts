import { ctx } from '@meow-house/sdk';

export interface HelloInput {
  who?: string;
}

/**
 * 纯函数：不碰 ctx，可以直接单测。
 *
 * 动作里凡是「能用参数算出来」的部分都该长这样——需要联网、需要模型、需要读写
 * 数据的那部分才留给默认导出的函数。这样测试不必伪造整个宿主。
 */
export function greet(who: string | undefined): string {
  const name = (who ?? '').trim() || '世界';
  return `你好，${name}！`;
}

/**
 * 动作的入口：`ctx.input` 是上一步的输出（第一步则是触发参数）。
 * 返回值会成为下一步的 `ctx.input`。
 */
export default async function hello(): Promise<{ greeting: string; action: string }> {
  const input = (ctx.input ?? {}) as HelloInput;
  const greeting = greet(input.who);
  await ctx.log(`hello 打招呼：${greeting}`);
  return { greeting, action: ctx.action?.id ?? 'hello' };
}
