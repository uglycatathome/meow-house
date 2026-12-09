// 猫咪名册：3D 小屋里的六只猫就说这六只，和「猫咪小窝 → 名册」(/api/agents 读 agents/*/agent.md)
// 必须是同一份事实。
//
// 为什么写死在前端：访客打开首页不发任何 /api 请求（HTML 才能整页缓存），但演示猫又必须和
// 真实名册对得上，所以这里存一份静态副本。名字/职业/品种由 tests/web/catRoster.test.ts 与
// agents/*/agent.md 逐项比对，改了猫的配置不更新这里，测试会红。
//
// intro 是「让我自我介绍一下」的正文：要说清具体职责——做什么、什么时候做、产出交到哪。
// 只写「我是记者」不算数。

/** @typedef {{ id: string, name: string, role: string, breed: string, room: string, tint: string, portrait: string, greeting: string, intro: string }} CatProfile */

/** 场景房间代号：L 客厅 / K 厨房 / D 餐厅 / S 书房 / G 阳光房 / H 门厅（见 index.html 的 roomCodeAt）。 */
export const CAT_ROSTER = [
  {
    id: 'news-editor',
    name: '狸花',
    role: '记者',
    breed: '狸花',
    room: 'D',
    tint: '#8a6a4f',
    portrait: 'news-editor',
    greeting: '刚回来，爪子还带着墨。有事快说，我四点还得再出门一趟。',
    intro:
      '我是记者。每天 04:00 出门把四十多个新闻源翻一遍，按投资、创业、副业、职业、选题、惠民六类归档，' +
      '只留标题和链接、不搬人家正文；09:30 和 17:00 再各跑一趟，免得早上的条目被源站挤出列表。挑出来的料交给主编。',
  },
  {
    id: 'digest-editor',
    name: '英短',
    role: '主编',
    breed: '英短',
    room: 'D',
    tint: '#9aa3ad',
    portrait: 'digest-editor',
    greeting: '（把报纸放下，扶了扶眼镜）今天能上桌的，就一条。',
    intro:
      '我是主编。04:30 从记者叼回来的标题里挑今天值得看的那一条——默认 1 条、最多 3 条，宁缺毋滥；' +
      '再按订阅者的身份写一句能直接照做的建议。一天就这一班，实在没料也会说一句，不让订阅者以为我停了。',
  },
  {
    id: 'postcat',
    name: '暹罗',
    role: '邮差',
    breed: '暹罗',
    room: 'H',
    tint: '#e8dcc8',
    portrait: 'postcat',
    greeting: '信我背好了，就等发车。',
    intro:
      '我是邮差。只在你设的两个时刻出车：每天那封日报，和每周那封周报，时间都在「配置 → 站点」里改。' +
      '队列里没到点的信，我一封都不提前发；发不出去会留底重试，三次都不成才记失败，不会悄悄吞掉。',
  },
  {
    id: 'invest-cat',
    name: '布偶',
    role: '投资分析师',
    breed: '布偶',
    room: 'S',
    tint: '#d8cfc4',
    portrait: 'invest-cat',
    greeting: '数字刚算完，温度还在正常挡。',
    intro:
      '我是投资分析师。工作日 18:00 更新三行：牛熊结论、位置温度（0 近底、100 近顶）、建议仓位；' +
      '周报正文每个交易日重算，到周报时刻交给邮差。温度只说现在站在区间哪一头，不预测涨跌，也不构成投资建议。',
  },
  {
    id: 'butler-cat',
    name: '缅因',
    role: '管家',
    breed: '缅因',
    room: 'L',
    tint: '#8c5a3c',
    portrait: 'butler-cat',
    greeting: '钥匙在我这儿。屋里都看过了，就等你一句话。',
    intro:
      '我是管家。每周一 10:00 把屋子巡一遍：另外五只猫的配置、动作库、最近的日志逐项对；' +
      '发现该修的就写成一份方案递给你，不擅自改配置。平时屋子安静，就是我在门口守着。',
  },
  {
    id: 'doctor-cat',
    name: '伯曼',
    role: '诊疗师',
    breed: '伯曼',
    room: 'G',
    tint: '#e8e2d9',
    portrait: 'doctor-cat',
    greeting: '（打了个哈欠，还是爬起来了）谁不舒服？',
    intro:
      '我是诊疗师。不排班，只在某只猫连续失败、调度卡住或状态坏掉的时候被叫醒：查日志、把那一班重跑回来、' +
      '修好再记一笔。修不动就叫人，不硬撑。',
  },
];

/** 没接实时状态时用的兜底立绘：文件缺失也不至于让对话卡开天窗。 */
export const FALLBACK_PORTRAIT = 'postcat';

const BY_ID = new Map(CAT_ROSTER.map((cat) => [cat.id, cat]));

/** 按 agent id 取名册条目；未知 agent 返回 undefined，由调用方退回后端给的 name/role。 */
export function profileFor(id) {
  return BY_ID.get(String(id));
}
