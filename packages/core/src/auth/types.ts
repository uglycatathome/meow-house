/**
 * 角色只此两种：`admin` 能看日志、改配置、点运行；`member` 只看自己的订阅与成品频道。
 * 这个枚举出现在会话、Cookie、SSE 订阅三处，别为了「更细的权限」提前加第三种——
 * 细粒度权限在 P3 走能力串，不在角色上加码。
 */
export type Role = 'admin' | 'member';

export type UserStatus = 'active' | 'disabled';
